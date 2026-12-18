import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { deposits } from '../src/db/schema';
import { adminAs, createErrand, createTestApp, deliverWebhook, savedCard, signIn, type TestApp } from './helpers';

/**
 * Customers don't check their ID, as on other delivery apps: they save a card or pay from their bank, and request
 * errands, as soon as they sign in. With no checked ID, they get no account number of their own either, which the
 * bank would only issue against a BVN in a checked name. Agents still check theirs (id-check-switches,
 * identity-types).
 */
describe('customers without an ID check', () => {
  let t: TestApp;
  let owner: Awaited<ReturnType<typeof adminAs>>;
  let finance: Awaited<ReturnType<typeof adminAs>>;

  beforeAll(async () => {
    t = await createTestApp();
    [owner, finance] = await Promise.all([adminAs(t, 'owner'), adminAs(t, 'finance')]);
  });
  afterAll(() => t.close());
  afterEach(() => vi.restoreAllMocks());

  it('save a card, or pay from their bank, and request errands as soon as they sign in', async () => {
    const customer = await signIn(t, 'customer');
    await savedCard(t, customer);
    expect(await createErrand(t, customer)).toMatchObject({ status: 'requested', payWith: 'card' });
    const fromBank = await signIn(t, 'customer');
    expect(await createErrand(t, fromBank, { payWith: 'transfer' })).toMatchObject({
      status: 'awaiting_payment',
      payWith: 'transfer',
    });
  });

  it('have no ID check to take, and neither the apps nor the panel are told of one', async () => {
    const customer = await signIn(t, 'customer');
    await request(t.http).get('/v1/me/identity').set(customer.headers).expect(404);
    await request(t.http)
      .post('/v1/me/identity')
      .set(customer.headers)
      .send({ consent: true, idType: 'nin', idNumber: '22212345678' })
      .expect(404);
    await request(t.http).post('/v1/me/identity/finish').set(customer.headers).expect(404);

    const config = (await request(t.http).get('/v1/config/ng').expect(200)).body;
    expect(config.settings.identity).toEqual({ agentIdTypes: ['nin', 'bvn'], agentCheck: true });
    expect(config.settings).not.toHaveProperty('topUps');

    const settings = (await request(t.http).get('/v1/admin/settings?country=NG').set(owner.headers).expect(200)).body
      .settings;
    expect(settings.identity).not.toHaveProperty('customerCheck');
    expect(settings.identity).not.toHaveProperty('customerIdTypes');
    expect(settings).not.toHaveProperty('topUps');
    await request(t.http).get('/v1/admin/id-checks?country=NG').set(owner.headers).expect(404);
    const overview = (await request(t.http).get('/v1/admin/overview?country=NG').set(owner.headers).expect(200)).body;
    expect(overview.attention).not.toHaveProperty('idChecks');
  });

  it('get no account number of their own: a transfer into one given before is kept for a person', async () => {
    const customer = await signIn(t, 'customer');
    await request(t.http).get('/v1/wallet/top-up').set(customer.headers).expect(404);
    // Nor a wallet: the balance and its history are the agent app's.
    for (const path of ['/v1/wallet', '/v1/wallet/transactions']) {
      const res = await request(t.http).get(path).set(customer.headers).expect(403);
      expect(res.body.error.code).toBe('wrong_app');
    }
    await request(t.http)
      .post('/v1/wallet/fixed-account')
      .set(customer.headers)
      .send({ bvn: '22212345678' })
      .expect(404);

    // Paid at the provider into an account number issued before: no top-up here has its reference.
    const reference = `T${randomUUID().replaceAll('-', '')}`;
    await t.payments.createTransferDeposit({
      reference,
      amountKobo: 700_000,
      expiresAt: new Date(Date.now() + 30 * 60_000),
    });
    t.payments.pay(reference);
    const paid = t.payments.webhook('charge.success', { id: 4_404, reference, channel: 'dedicated_nuban' });
    await deliverWebhook(t, paid).expect(200);
    expect(await t.db.select().from(deposits).where(eq(deposits.reference, reference))).toHaveLength(0);
    const alerts = (await request(t.http).get('/v1/admin/alerts?country=NG').set(finance.headers).expect(200)).body
      .alerts as Array<{ kind: string; message: string }>;
    expect(alerts.some((a) => a.kind === 'deposit_unknown' && a.message.includes(reference))).toBe(true);
  });

  it("leave a payment into an account number from before to be sent again while it can't be confirmed", async () => {
    const alertsAbout = async (reference: string) =>
      (
        (await request(t.http).get('/v1/admin/alerts?country=NG').set(finance.headers).expect(200)).body
          .alerts as Array<{
          kind: string;
          message: string;
        }>
      ).filter((a) => a.kind === 'deposit_unknown' && a.message.includes(reference));
    const reference = `T${randomUUID().replaceAll('-', '')}`;
    await t.payments.createTransferDeposit({
      reference,
      amountKobo: 300_000,
      expiresAt: new Date(Date.now() + 30 * 60_000),
    });
    const told = t.payments.webhook('charge.success', { id: 4_405, reference, channel: 'dedicated_nuban' });
    // The provider can't be asked about it: answered as not done, so it delivers the webhook again later.
    const verify = vi.spyOn(t.payments, 'verifyPayment').mockRejectedValueOnce(new Error('connect ETIMEDOUT'));
    expect((await deliverWebhook(t, told)).status).toBeGreaterThanOrEqual(500);
    expect(verify).toHaveBeenCalledWith(reference);
    // Not shown as paid yet: the same.
    expect((await deliverWebhook(t, told)).status).toBeGreaterThanOrEqual(500);
    expect(await alertsAbout(reference)).toHaveLength(0);
    // Delivered again once the provider shows it paid: finance is told, once, and nothing is credited.
    t.payments.pay(reference);
    await deliverWebhook(t, told).expect(200);
    await deliverWebhook(t, told).expect(200);
    expect(await alertsAbout(reference)).toHaveLength(1);
    expect(await t.db.select().from(deposits).where(eq(deposits.reference, reference))).toHaveLength(0);
  });

  it("aren't forgotten by the migration while a payments provider still has their own account numbers open", async () => {
    const migration = readFileSync(resolve(__dirname, '../drizzle/0058_customers_without_id_check.sql'), 'utf8');
    const guard = migration.split('--> statement-breakpoint')[0]!;
    // The guard against own account numbers as the table held them, in a table of this test's own.
    const run = (accounts: Array<[provider: string, status: string]>) =>
      t.db.transaction(async (tx) => {
        await tx.execute(
          sql`create temp table fixed_accounts (provider text not null, status text not null) on commit drop`,
        );
        for (const [provider, status] of accounts) {
          await tx.execute(sql`insert into fixed_accounts (provider, status) values (${provider}, ${status})`);
        }
        await tx.execute(sql.raw(guard));
      });
    await expect(run([['paystack', 'active']])).rejects.toThrow(/close each at its provider/i);
    await expect(run([['flutterwave', 'pending']])).rejects.toThrow(/close each at its provider/i);
    // The fake bank of development, and an account a provider never issued, leave nothing open anywhere.
    await expect(
      run([
        ['fake', 'active'],
        ['paystack', 'failed'],
      ]),
    ).resolves.toBeUndefined();
  });

  it('leave no ID check records or own account numbers behind', async () => {
    const { rows } = await t.db.execute<{ checks: string | null; accounts: string | null }>(
      sql`select to_regclass('public.customer_verifications') as checks, to_regclass('public.fixed_accounts') as accounts`,
    );
    expect(rows[0]).toEqual({ checks: null, accounts: null });
  });
});
