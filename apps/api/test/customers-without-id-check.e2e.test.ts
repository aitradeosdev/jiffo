import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deposits } from '../src/db/schema';
import { adminAs, balanceOf, createErrand, createTestApp, deliverWebhook, fund, signIn, type TestApp } from './helpers';

/**
 * Customers don't check their ID, as on other delivery apps: they add money and request errands as soon as they
 * sign in. With no checked ID, they get no account number of their own either, which the bank would only issue
 * against a BVN in a checked name. Agents still check theirs (id-check-switches, identity-types).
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

  it('add money and request errands as soon as they sign in', async () => {
    const customer = await signIn(t, 'customer');
    await fund(t, customer);
    expect((await balanceOf(t, customer)).balanceKobo).toBe(5_000_000);
    await createErrand(t, customer);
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

  it('leave no ID check records or own account numbers behind', async () => {
    const { rows } = await t.db.execute<{ checks: string | null; accounts: string | null }>(
      sql`select to_regclass('public.customer_verifications') as checks, to_regclass('public.fixed_accounts') as accounts`,
    );
    expect(rows[0]).toEqual({ checks: null, accounts: null });
  });
});
