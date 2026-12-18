import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deposits } from '../src/db/schema';
import { adminAs, balanceOf, createTestApp, deliverWebhook, signIn, type Person, type TestApp } from './helpers';

/** Abuse cases for top-ups: forged routes, unknown references and races. */
describe('top-ups under abuse', () => {
  let t: TestApp;
  let finance: Awaited<ReturnType<typeof adminAs>>;

  beforeAll(async () => {
    t = await createTestApp();
    finance = await adminAs(t, 'finance');
  });
  afterAll(() => t.close());
  /** Open alerts of a kind about one reference: tests running alongside raise their own. */
  const alertsOf = async (kind: string, reference: string) =>
    (
      (await request(t.http).get('/v1/admin/alerts?country=NG').set(finance.headers).expect(200)).body.alerts as Array<{
        kind: string;
        message: string;
        resolvedAt: string | null;
      }>
    ).filter((a) => a.kind === kind && !a.resolvedAt && a.message.includes(reference));
  const deposit = (who: Person, body: Record<string, unknown> = {}) =>
    request(t.http)
      .post('/v1/wallet/deposits')
      .set(who.headers)
      .send({ amountKobo: 500_000, ...body });
  async function customer() {
    const who = await signIn(t, 'customer');
    await request(t.http).patch('/v1/me').set(who.headers).send({ lastName: 'Okafor' }).expect(200);
    return who;
  }

  describe('a charge dressed as a transfer into an own account number', () => {
    it('is checked as the one-time top-up its reference names, and credited once', async () => {
      const who = await customer();
      const res = await deposit(who).expect(201);
      const [row] = await t.db.select().from(deposits).where(eq(deposits.id, res.body.id));
      // A signed event dressed up as a dedicated-account payment, naming a one-time top-up's reference.
      t.payments.pay(row!.reference);
      const forged = t.payments.webhook('charge.success', {
        id: 77,
        reference: row!.reference,
        channel: 'dedicated_nuban',
      });
      await deliverWebhook(t, forged);
      const all = await t.db.select().from(deposits).where(eq(deposits.userId, who.userId));
      expect(all.filter((d) => d.method === 'fixed')).toHaveLength(0);
      // Credited once, as the one-time top-up it is.
      expect((await balanceOf(t, who)).balanceKobo).toBe(500_000);
    });
  });

  describe('unknown references', () => {
    it('raises an alert for a paid top-up nobody here knows, and only once the provider confirms it', async () => {
      // Never paid: nothing to look at.
      const unpaid = `jd-${randomUUID()}`;
      await deliverWebhook(t, t.payments.webhook('charge.success', { id: 78, reference: unpaid })).expect(200);
      expect(await alertsOf('deposit_unknown', unpaid)).toHaveLength(0);
      // Paid at the provider, but no top-up here has that reference.
      const reference = `jd-${randomUUID()}`;
      await t.payments.createTransferDeposit({
        reference,
        amountKobo: 500_000,
        expiresAt: new Date(Date.now() + 30 * 60_000),
      });
      await deliverWebhook(t, t.payments.pay(reference)).expect(200);
      expect(await alertsOf('deposit_unknown', reference)).toHaveLength(1);
    });
  });

  describe('races', () => {
    it('opens no more than three top-ups from ten requests at once', async () => {
      const who = await customer();
      const results = await Promise.all(Array.from({ length: 10 }, () => deposit(who)));
      expect(results.filter((r) => r.status === 201)).toHaveLength(3);
      expect(results.filter((r) => r.status !== 201).every((r) => r.status === 429)).toBe(true);
    });

    it('makes one top-up from ten identical requests with one key', async () => {
      const who = await customer();
      const requestId = randomUUID();
      const results = await Promise.all(Array.from({ length: 10 }, () => deposit(who, { requestId })));
      // Each gets the same top-up, or hears it is still being opened: never a second one.
      const created = results.filter((r) => r.status === 201);
      const waiting = results.filter((r) => r.status === 409 && r.body.error.code === 'top_up_in_progress');
      expect(created.length + waiting.length).toBe(10);
      expect(new Set(created.map((r) => r.body.id)).size).toBe(1);
      expect(await t.db.select().from(deposits).where(eq(deposits.userId, who.userId))).toHaveLength(1);
    });
  });
});
