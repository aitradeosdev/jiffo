import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { errands } from '../src/db/schema';
import { adminAs, createErrand, createTestApp, deliverWebhook, moneyProbes, signIn, type TestApp } from './helpers';

/** Fee 250,000 kobo with its 10% service fee: what an errand paid from the bank pays before it goes out. */
const PAID = 275_000;

/** Abuse cases for the provider's word that a customer paid: forged and repeated webhooks, and unknown references. */
describe('payment webhooks under abuse', () => {
  let t: TestApp;
  let finance: Awaited<ReturnType<typeof adminAs>>;

  beforeAll(async () => {
    t = await createTestApp();
    finance = await adminAs(t, 'finance');
  });
  afterAll(() => t.close());

  const { trialBalance, paymentsFor, paidFor } = moneyProbes(() => t);
  /** Open alerts of a kind about one reference: tests running alongside raise their own. */
  const alertsOf = async (kind: string, reference: string) =>
    (
      (await request(t.http).get('/v1/admin/alerts?country=NG').set(finance.headers).expect(200)).body.alerts as Array<{
        kind: string;
        message: string;
        resolvedAt: string | null;
      }>
    ).filter((a) => a.kind === kind && !a.resolvedAt && a.message.includes(reference));
  const statusOf = async (errandId: string) =>
    (await t.db.select({ status: errands.status }).from(errands).where(eq(errands.id, errandId)))[0]!.status;
  /** An errand to be paid by transfer, and the reference of the account number it is paid into. */
  async function transferErrand() {
    const customer = await signIn(t, 'customer');
    const errand = await createErrand(t, customer, { payWith: 'transfer' });
    const asked = await request(t.http)
      .post(`/v1/errands/${errand.id}/pay`)
      .set(customer.headers)
      .send({ method: 'transfer' })
      .expect(200);
    return { errand, reference: asked.body.payment.reference as string };
  }

  it('refuses a webhook with a wrong signature, and records nothing from it', async () => {
    const { errand, reference } = await transferErrand();
    const hook = t.payments.pay(reference);
    const forged = await deliverWebhook(t, { body: hook.body, signature: 'f'.repeat(128) }).expect(401);
    expect(forged.body.error.code).toBe('invalid_signature');
    expect(await paidFor(errand.id)).toBe(0);
    expect(await statusOf(errand.id)).toBe('awaiting_payment');
    expect((await paymentsFor(errand.id)).map((p) => p.status)).toEqual(['pending']);
  });

  it('records a payment once, however many times or ways the provider tells of it', async () => {
    const { errand, reference } = await transferErrand();
    const hook = t.payments.pay(reference);
    expect((await deliverWebhook(t, hook).expect(200)).body).toEqual({ received: true });
    // The provider delivers the same event again: acknowledged, not recorded twice.
    expect((await deliverWebhook(t, hook).expect(200)).body).toEqual({ received: true, duplicate: true });
    // Another signed event about the same reference, dressed as a transfer into an own account number: checked
    // with the provider as the payment its reference names, which is already in.
    const dressed = t.payments.webhook('charge.success', {
      id: Math.floor(Math.random() * 1e9),
      reference,
      channel: 'dedicated_nuban',
    });
    expect((await deliverWebhook(t, dressed).expect(200)).body).toEqual({ received: true });
    expect(await paidFor(errand.id)).toBe(PAID);
    expect(await statusOf(errand.id)).toBe('requested');
    expect((await paymentsFor(errand.id)).map((p) => [p.status, p.amountKobo])).toEqual([['succeeded', PAID]]);
    expect(await trialBalance()).toBe(0);
  });

  it('raises an alert for a paid reference nobody here knows, only once the provider confirms it', async () => {
    // Never paid: nothing to look at.
    const unpaid = `jd-${randomUUID()}`;
    await deliverWebhook(
      t,
      t.payments.webhook('charge.success', { id: Math.floor(Math.random() * 1e9), reference: unpaid }),
    ).expect(200);
    expect(await alertsOf('deposit_unknown', unpaid)).toHaveLength(0);
    // Paid at the provider, but no payment here has that reference: finance finds whose money it is.
    const reference = `jd-${randomUUID()}`;
    await t.payments.createTransferDeposit({
      reference,
      amountKobo: 500_000,
      expiresAt: new Date(Date.now() + 30 * 60_000),
    });
    const hook = t.payments.pay(reference);
    await deliverWebhook(t, hook).expect(200);
    await deliverWebhook(t, hook).expect(200);
    expect(await alertsOf('deposit_unknown', reference)).toHaveLength(1);
  });
});
