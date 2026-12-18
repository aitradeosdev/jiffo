import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WalletService } from '../src/money/wallet.service';
import {
  act,
  adminAs,
  balanceOf,
  createErrand,
  createTestApp,
  deliverWebhook,
  savedCard,
  signIn,
  type Person,
  type TestApp,
  clearReconciliationPauses,
  signed,
} from './helpers';

type Admin = Awaited<ReturnType<typeof adminAs>>;

describe('admin money', () => {
  let t: TestApp;
  let finance: Admin;
  let ops: Admin;
  let support: Admin;
  let owner: Admin;
  let customer: Person;
  let agent: Person;

  beforeAll(async () => {
    t = await createTestApp();
    [finance, ops, support, owner] = await Promise.all([
      adminAs(t, 'finance'),
      adminAs(t, 'operations'),
      adminAs(t, 'support'),
      adminAs(t, 'owner'),
    ]);
    customer = await signIn(t, 'customer');
    agent = await signIn(t, 'agent');
    await request(t.http).patch('/v1/me').set(agent.headers).send({ lastName: 'Bakare' }).expect(200);
    await savedCard(t, customer);
  });
  afterAll(() => t.close());

  const get = (path: string, who: Admin = support) => request(t.http).get(`/v1/admin/money/${path}`).set(who.headers);
  /** An adjustment as finance makes it: one admin asks, and someone else with money access approves. */
  const adjust = async (body: Record<string, unknown>, who: Admin = finance) => {
    const asked = await request(t.http)
      .post('/v1/admin/money/adjustments')
      .set(who.headers)
      .send({ requestId: randomUUID(), note: 'Goodwill for a late delivery', ...body });
    if (asked.status !== 202) return asked;
    return request(t.http)
      .post(`/v1/admin/approvals/${asked.body.approval.id}/approve`)
      .set((who === owner ? finance : owner).headers)
      .send({});
  };
  const trialBalance = () => t.app.get(WalletService).trialBalance();

  it('sums what Jiffo holds and earns, and where it came from', async () => {
    // Other files in the run move revenue too (adjustments come out of it), so this one's change is compared.
    const before = (await get('summary?country=NG&days=7').expect(200)).body;
    const errand = await createErrand(t, customer);
    await act(t, agent, errand.id, 'accept');
    await act(t, agent, errand.id, 'start');
    await act(t, agent, errand.id, 'mark_delivered');
    const pin = (await request(t.http).get(`/v1/errands/${errand.id}/pin`).set(customer.headers).expect(200)).body.pin;
    await act(t, agent, errand.id, 'confirm_pin', { pin });

    const res = await get('summary?country=NG&days=7').expect(200);
    expect(res.body.days).toBe(7);
    expect(res.body.daily).toHaveLength(7);
    // Customers keep no money with Jiffo: they pay for each errand by card or from their bank.
    expect(res.body.held).not.toHaveProperty('customerWalletsKobo');
    expect(res.body.held.agentHeldKobo).toBeGreaterThan(0);
    expect(res.body).not.toHaveProperty('topUps');
    // The errand's card payment, and what the provider charged for it and for checking the card when it was saved.
    expect(res.body.payments.count).toBeGreaterThanOrEqual(before.payments.count + 1);
    expect(res.body.payments.kobo).toBeGreaterThanOrEqual(before.payments.kobo + 275_000);
    expect(res.body.providerCharges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'card_payment', label: 'Card payment fees' }),
        expect.objectContaining({ kind: 'card_check', label: 'Card checks' }),
      ]),
    );
    expect(res.body.platform.revenueKobo).toBeGreaterThan(before.platform.revenueKobo);
    // Other tests in the run add their own sources; this run's errand shows as service fees and commission.
    expect(res.body.revenue).toContainEqual(
      expect.objectContaining({ kind: 'settle', label: 'Service fees and commission' }),
    );
    // Revenue over the period adds up to the day-by-day series.
    const fromDays = res.body.daily.reduce((s: number, d: { revenueKobo: number }) => s + d.revenueKobo, 0);
    expect(fromDays).toBe(res.body.revenue.reduce((s: number, r: { kobo: number }) => s + r.kobo, 0));
    await get('summary?country=NG&days=500').expect(400);
  });

  it("adjusts agents' balances by hand, for finance and owners only, once per request", async () => {
    const before = (await balanceOf(t, agent)).availableKobo;
    const credit = { personId: agent.userId, account: 'agent_available', direction: 'credit', amountKobo: 50_000 };
    for (const who of [ops, support]) expect((await adjust(credit, who)).status).toBe(403);

    const body = { ...credit, requestId: randomUUID() };
    expect((await adjust(body)).body).toMatchObject({ posted: true });
    // The same form submitted twice moves the money once.
    expect((await adjust(body)).body).toMatchObject({ posted: false });
    expect((await balanceOf(t, agent)).availableKobo).toBe(before + 50_000);
    const history = await request(t.http).get('/v1/wallet/transactions').set(agent.headers).expect(200);
    const latest = history.body.transactions?.[0] ?? history.body[0];
    expect(latest).toMatchObject({ amountKobo: 50_000, label: 'Adjustment by Jiffo support' });

    // A debit can't take more than is there.
    expect((await adjust({ ...credit, direction: 'debit', amountKobo: 999_999_00 })).status).toBe(409);
    // Customers keep no money with Jiffo: there is nothing of theirs to adjust.
    const wallet = await adjust({ ...credit, personId: customer.userId, account: 'customer_wallet' });
    expect(wallet.status).toBe(400);
    expect(wallet.body.error.issues).toEqual([expect.objectContaining({ path: 'account' })]);
    expect((await adjust({ ...credit, personId: customer.userId })).body.error.code).toBe('wrong_account');
    const stranger = await signIn(t, 'customer');
    const theirs = await createErrand(t, (await savedCard(t, stranger), stranger));
    expect((await adjust({ ...credit, amountKobo: 1_000, errandId: theirs.id })).body.error.code).toBe(
      'errand_not_theirs',
    );
    expect((await adjust({ ...credit, amountKobo: 100_000_001 })).status).toBe(400);
    await adjust({ ...credit, direction: 'debit', note: 'Reversing the goodwill credit' }, owner).then((r) =>
      expect(r.status).toBe(200),
    );
    expect((await balanceOf(t, agent)).availableKobo).toBe(before);

    const audit = await request(t.http)
      .get(`/v1/admin/audit?targetType=person&targetId=${agent.userId}`)
      .set(owner.headers)
      .expect(200);
    expect(audit.body.entries.map((e: { action: string }) => e.action)).toEqual(['money.adjust', 'money.adjust']);
    expect(await trialBalance()).toBe(0);
  });

  it('lists payments and withdrawals, and finds them by person or reference', async () => {
    // An errand paid by card, charged when an agent accepted it.
    const byCard = await createErrand(t, customer);
    await act(t, await signIn(t, 'agent'), byCard.id, 'accept');
    // One paid by transfer, from an account in someone else's name, and one still waiting for its transfer.
    const payer = await signIn(t, 'customer');
    await request(t.http)
      .patch('/v1/me')
      .set(payer.headers)
      .send({ firstName: 'Kemi', lastName: 'Bakare' })
      .expect(200);
    const startTransfer = async () => {
      const errand = await createErrand(t, payer, { payWith: 'transfer' });
      const res = await request(t.http)
        .post(`/v1/errands/${errand.id}/pay`)
        .set(payer.headers)
        .send({ method: 'transfer' })
        .expect(200);
      return { errand, reference: res.body.payment.reference as string };
    };
    const byTransfer = await startTransfer();
    await deliverWebhook(t, t.payments.pay(byTransfer.reference, { senderName: 'OKAFOR CHIDI' })).expect(200);
    const waiting = await startTransfer();
    // And one whose card was declined when an agent accepted.
    t.payments.nextCharge = 'declined';
    const declined = await createErrand(t, customer);
    await act(t, await signIn(t, 'agent'), declined.id, 'accept', {}, 409);
    t.payments.nextCharge = 'success';

    type Row = { reference: string; errandId: string | null; purpose: string; person: { id: string } };
    const list = async (query = '') =>
      (await get(`payments?country=NG${query}`).expect(200)).body.payments as Array<Row & Record<string, unknown>>;
    const all = await list();
    const card = all.find((p) => p.errandId === byCard.id && p.status === 'succeeded')!;
    expect(card).toMatchObject({
      method: 'card',
      purpose: 'errand',
      amountKobo: 275_000,
      paidKobo: 275_000,
      feesKobo: expect.any(Number),
      refundedKobo: 0,
      card: { brand: expect.any(String), last4: expect.any(String) },
      senderName: null,
      senderMismatch: false,
      person: { id: customer.userId },
    });
    const bank = all.find((p) => p.errandId === byTransfer.errand.id)!;
    expect(bank).toMatchObject({
      method: 'transfer',
      status: 'succeeded',
      paidKobo: 275_000,
      card: null,
      senderName: 'OKAFOR CHIDI',
      senderBank: 'Test Bank',
      senderMismatch: true,
      person: { id: payer.userId },
    });
    // The small charge that checked the customer's card when it was saved is given back.
    const check = all.find((p) => p.purpose === 'card_check' && p.person.id === customer.userId)!;
    expect(check).toMatchObject({ status: 'succeeded', errandId: null });
    expect(check.refundedKobo).toBe(check.paidKobo);
    const failed = all.find((p) => p.errandId === declined.id)!;
    expect(failed).toMatchObject({ status: 'failed', failureReason: 'declined' });

    const references = async (query: string) => (await list(query)).map((p) => p.reference);
    expect(await references('&filter=mismatch')).toContain(bank.reference);
    expect(await references('&filter=mismatch')).not.toContain(card.reference);
    expect(await references('&filter=pending')).toContain(waiting.reference);
    expect(await references('&filter=pending')).not.toContain(bank.reference);
    expect(await references('&filter=failed')).toContain(failed.reference);
    expect(await references(`&q=${bank.reference}`)).toEqual([bank.reference]);
    expect(await references(`&q=${encodeURIComponent(payer.phone)}`)).toEqual(
      expect.arrayContaining([bank.reference, waiting.reference]),
    );
    // Top-ups are gone from the panel with the wallet.
    await get('deposits?country=NG').expect(404);

    // The agent withdraws to their own account.
    await adjust({
      personId: agent.userId,
      account: 'agent_available',
      direction: 'credit',
      amountKobo: 200_000,
      note: 'Bonus for the launch week',
    }).then((r) => expect(r.status).toBe(200));
    t.payments.accounts.set('058:0123456789', 'TUNDE BAKARE');
    await signed(t, agent).put('/v1/payout-account').send({ bankCode: '058', accountNumber: '0123456789' }).expect(200);
    const sent = await signed(t, agent)
      .post('/v1/wallet/withdrawals')
      .send({ requestId: randomUUID(), amountKobo: 100_000, speed: 'instant' })
      .expect(201);
    const payouts = await get('payouts?country=NG&filter=pending').expect(200);
    expect(payouts.body.payouts.find((p: { id: string }) => p.id === sent.body.id)).toMatchObject({
      status: 'processing',
      speed: 'instant',
      feeKobo: 10_000,
      accountLast4: '6789',
      person: { id: agent.userId },
    });
    expect(JSON.stringify(payouts.body)).not.toContain('0123456789');
  });

  it('shows the nightly checks', async () => {
    await t.jobs.run('reconcile.daily');
    await clearReconciliationPauses(t);
    const runs = await get('reconciliation?country=NG').expect(200);
    expect(runs.body[0]).toMatchObject({ countryCode: 'NG', provider: expect.any(String) });
  });
});
