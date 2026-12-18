import { randomUUID } from 'node:crypto';
import { and, eq, gt, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  journalEntries,
  ledgerAccounts,
  paymentCards,
  payments,
  postings,
  refunds,
  settingsVersions,
} from '../src/db/schema';
import { PaymentsProviderError } from '../src/adapters/payments';
import { returnAllowed } from '../src/money/cards.service';
import { ReconciliationService } from '../src/money/reconciliation.service';
import { adminAs, approved, createTestApp, deliverWebhook, signIn, type Person, type TestApp } from './helpers';

/** The customer app's way back from the payment page. */
const RETURN_TO = 'jiffo://payment-done';
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Customers save cards the way Uber and Glovo have them do: a small payment on the provider's own checkout,
 * given straight back. The card's token stays on the server, encrypted; the apps only ever see its brand and
 * last four digits.
 */
describe('saved cards', () => {
  let t: TestApp;
  let finance: Awaited<ReturnType<typeof adminAs>>;

  beforeAll(async () => {
    t = await createTestApp();
    finance = await adminAs(t, 'finance');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    t.payments.nextRefundStatus = 'pending';
    t.payments.rejectNextRefund = null;
    t.payments.unreachableNextRefund = false;
    t.payments.loseNextRefundAnswer = false;
  });
  afterAll(() => t.close());

  const start = (who: Person, body: Record<string, unknown> = {}) =>
    request(t.http)
      .post('/v1/payment-methods/cards')
      .set(who.headers)
      .send({ returnTo: RETURN_TO, ...body });
  const confirm = (who: Person, reference: string) =>
    request(t.http).post('/v1/payment-methods/cards/confirm').set(who.headers).send({ reference });
  const cardsOf = async (who: Person) =>
    (await request(t.http).get('/v1/payment-methods').set(who.headers).expect(200)).body.cards as Array<{
      id: string;
      last4: string;
      isDefault: boolean;
      expired: boolean;
    }>;
  const paymentOf = async (reference: string) =>
    (await t.db.select().from(payments).where(eq(payments.reference, reference)))[0]!;
  const refundsOf = async (reference: string) =>
    t.db
      .select()
      .from(refunds)
      .where(eq(refunds.paymentId, (await paymentOf(reference)).id));
  const refundOf = async (reference: string) => {
    const all = await refundsOf(reference);
    expect(all).toHaveLength(1);
    return all[0]!;
  };
  /** What a journal did to each account, + for debits and - for credits. */
  const journal = async (key: string) => {
    const rows = await t.db
      .select({ type: ledgerAccounts.type, amount: postings.amount })
      .from(postings)
      .innerJoin(journalEntries, eq(journalEntries.id, postings.journalId))
      .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, postings.accountId))
      .where(eq(journalEntries.key, key));
    return Object.fromEntries(rows.map((r) => [r.type, Number(r.amount)]));
  };
  const alerts = async (kind: string) =>
    (
      (await request(t.http).get('/v1/admin/alerts?country=NG').set(finance.headers).expect(200)).body as {
        alerts: Array<{ kind: string; message: string; resolvedAt: string | null; data: Record<string, unknown> }>;
      }
    ).alerts.filter((a) => a.kind === kind && !a.resolvedAt);
  /** Where the return page sends the browser: its refresh and its link must agree. */
  const sentBackTo = (page: string) => {
    const refresh = /http-equiv="refresh" content="0;url=([^"]+)"/.exec(page)?.[1] ?? null;
    const link = /<a href="([^"]+)"/.exec(page)?.[1] ?? null;
    expect(refresh).toBe(link);
    return refresh?.replaceAll('&amp;', '&') ?? null;
  };
  /** The provider's refunds for one payment. */
  const atProvider = (reference: string) => [...t.payments.refunds.values()].filter((r) => r.reference === reference);

  /** Adds a card the whole way: the check, the checkout, the webhook and the app's confirm. */
  async function addCard(who: Person, card: Parameters<TestApp['payments']['payCard']>[1] = {}) {
    const started = await start(who).expect(201);
    await deliverWebhook(t, t.payments.payCard(started.body.reference, card)).expect(200);
    const done = await confirm(who, started.body.reference).expect(200);
    return { reference: started.body.reference as string, ...done.body };
  }

  it('saves a card from a ₦50 payment that is given straight back', async () => {
    const customer = await signIn(t, 'customer');
    const checkout = vi.spyOn(t.payments, 'startCardPayment');
    const started = await start(customer).expect(201);
    const reference = started.body.reference as string;
    expect(started.body).toEqual({
      reference: expect.stringMatching(/^jc-/),
      checkoutUrl: `https://checkout.fake.test/${reference}`,
      amountKobo: 5_000,
    });
    // The provider gets an address made from the customer's id, never their phone or name, and sends them
    // back to our page, which knows where in the app they came from.
    expect(checkout).toHaveBeenCalledWith({
      reference,
      amountKobo: 5_000,
      email: `${customer.userId}@customers.jiffoapp.com`,
      callbackUrl: expect.stringMatching(/\/v1\/payments\/return$/),
    });
    expect((await confirm(customer, reference).expect(200)).body).toEqual({ status: 'pending' });

    // Paid on the checkout; the provider's webhook hasn't come yet. Our page sends the customer back into the
    // app by itself, with a link to tap should the browser hold back.
    t.payments.payCard(reference);
    const back = await request(t.http)
      .get(`/v1/payments/return?trxref=${reference}&reference=${reference}`)
      .expect(200);
    expect(sentBackTo(back.text)).toBe(`${RETURN_TO}?reference=${reference}`);
    expect(back.headers['cache-control']).toContain('no-store');

    const done = await confirm(customer, reference).expect(200);
    expect(done.body).toEqual({
      status: 'saved',
      card: {
        id: expect.any(String),
        brand: 'visa',
        last4: '4081',
        expMonth: 12,
        expYear: 2030,
        bank: 'Test Bank',
        isDefault: true,
        expired: false,
      },
    });
    expect(await cardsOf(customer)).toEqual([done.body.card]);
    // What charges the card again never leaves the server, and is kept encrypted.
    expect(JSON.stringify(done.body)).not.toContain('AUTH_');
    const stored = await t.db.execute<{ token: string }>(
      sql`select token from payment_cards where id = ${done.body.card.id}`,
    );
    expect(stored.rows[0]!.token).toMatch(/^enc:/);
    const [card] = await t.db.select().from(paymentCards).where(eq(paymentCards.id, done.body.card.id));
    expect(card!.token).toMatch(/^AUTH_fake_/);
    expect(card!.email).toBe(`${customer.userId}@customers.jiffoapp.com`);

    // The ₦50 went straight back, and is owed to the customer until the bank has it.
    const payment = await paymentOf(reference);
    expect(payment).toMatchObject({ status: 'succeeded', paidKobo: 5_000, feesKobo: 75, cardId: card!.id });
    const refund = await refundOf(reference);
    expect(refund).toMatchObject({ amountKobo: 5_000, status: 'pending', reason: 'card_check', attempts: 1 });
    expect(t.payments.refunds.get(refund.providerRefundId!)).toMatchObject({ reference, amountKobo: 5_000 });
    // Jiffo keeps nothing: the provider's fee on the check is Jiffo's cost.
    expect(await journal(`payment:${payment.id}`)).toEqual({
      provider_cash: 4_925,
      provider_fees: 75,
      refunds_in_transit: -5_000,
    });

    await deliverWebhook(t, t.payments.settleRefund(refund.providerRefundId!, 'processed')).expect(200);
    expect(await refundOf(reference)).toMatchObject({ status: 'processed', completedAt: expect.any(Date) });
    expect(await journal(`refund:${refund.id}`)).toEqual({ refunds_in_transit: 5_000, provider_cash: -5_000 });
  });

  it('takes the webhook and the app in either order, and repeats of both, once', async () => {
    const customer = await signIn(t, 'customer');
    const { reference } = (await start(customer).expect(201)).body;
    const hook = t.payments.payCard(reference);
    await deliverWebhook(t, hook).expect(200);
    await deliverWebhook(t, hook).expect(200);
    // The same news again under another event id.
    await deliverWebhook(t, t.payments.webhook('charge.success', { id: 424242, reference })).expect(200);
    const first = await confirm(customer, reference).expect(200);
    const again = await confirm(customer, reference).expect(200);
    expect(again.body).toEqual(first.body);
    expect(await cardsOf(customer)).toHaveLength(1);
    await refundOf(reference);
    expect(atProvider(reference)).toHaveLength(1);
  });

  it('saves each card once, and still gives the check back', async () => {
    const customer = await signIn(t, 'customer');
    const first = await addCard(customer);
    const second = await addCard(customer);
    expect(second.status).toBe('saved');
    expect(second.card.id).toBe(first.card.id);
    expect(await cardsOf(customer)).toHaveLength(1);
    await refundOf(first.reference);
    await refundOf(second.reference);
  });

  it('saves nothing from a declined card, and saves it if the customer pays after all', async () => {
    const customer = await signIn(t, 'customer');
    const { reference } = (await start(customer).expect(201)).body;
    t.payments.failCard(reference);
    expect((await confirm(customer, reference).expect(200)).body).toEqual({ status: 'failed', reason: 'declined' });
    expect(await cardsOf(customer)).toEqual([]);
    expect(await refundsOf(reference)).toEqual([]);
    expect(await journal(`payment:${(await paymentOf(reference)).id}`)).toEqual({});

    // An hour on, it is closed as not paid.
    await t.db
      .update(payments)
      .set({ createdAt: new Date(Date.now() - 2 * HOUR_MS) })
      .where(eq(payments.reference, reference));
    await t.jobs.run('payments.retry');
    expect(await paymentOf(reference)).toMatchObject({ status: 'failed', failureReason: 'declined' });

    // Then the customer tries another card on the same checkout, and it goes through: it still counts.
    await deliverWebhook(t, t.payments.payCard(reference, { last4: '5060', brand: 'verve' })).expect(200);
    expect((await confirm(customer, reference).expect(200)).body).toMatchObject({
      status: 'saved',
      card: { brand: 'verve', last4: '5060' },
    });
    await refundOf(reference);
  });

  it("gives back the payment of a card that can't be charged again, and saves nothing", async () => {
    const customer = await signIn(t, 'customer');
    const done = await addCard(customer, { reusable: false });
    expect(done).toMatchObject({ status: 'failed', reason: 'not_reusable' });
    expect(await cardsOf(customer)).toEqual([]);
    expect(await refundOf(done.reference)).toMatchObject({ amountKobo: 5_000, status: 'pending' });
  });

  it('sends the customer back only to the app', async () => {
    const customer = await signIn(t, 'customer');
    for (const returnTo of ['https://evil.example/steal', 'javascript:alert(1)', 'jiffo-agent://payment-done']) {
      const refused = await start(customer, { returnTo }).expect(400);
      expect(refused.body.error.code).toBe('return_not_allowed');
    }
    // Our page has nowhere to send a reference it doesn't know, and says nothing about it.
    const unknown = await request(t.http).get(`/v1/payments/return?reference=jc-${randomUUID()}`).expect(200);
    expect(sentBackTo(unknown.text)).toBeNull();
    expect(unknown.text).toContain('Jiffo');
    expect(unknown.headers['content-type']).toContain('text/html');
    // Flutterwave comes back with tx_ref.
    const { reference } = (await start(customer).expect(201)).body;
    const back = await request(t.http).get(`/v1/payments/return?status=successful&tx_ref=${reference}`).expect(200);
    expect(sentBackTo(back.text)).toBe(`${RETURN_TO}?reference=${reference}`);
  });

  it('removes cards, and keeps one of the rest as the default', async () => {
    const customer = await signIn(t, 'customer');
    const a = (await addCard(customer, { last4: '1111' })).card;
    const b = (await addCard(customer, { last4: '2222' })).card;
    const c = (await addCard(customer, { last4: '3333' })).card;
    expect((await cardsOf(customer)).map((x) => [x.last4, x.isDefault])).toEqual([
      ['1111', true],
      ['3333', false],
      ['2222', false],
    ]);

    const chosen = await request(t.http)
      .post(`/v1/payment-methods/cards/${c.id}/default`)
      .set(customer.headers)
      .expect(200);
    expect(chosen.body.cards.map((x: { last4: string; isDefault: boolean }) => [x.last4, x.isDefault])).toEqual([
      ['3333', true],
      ['2222', false],
      ['1111', false],
    ]);

    const [token] = await t.db
      .select({ token: paymentCards.token })
      .from(paymentCards)
      .where(eq(paymentCards.id, c.id));
    const removed = await request(t.http).delete(`/v1/payment-methods/cards/${c.id}`).set(customer.headers).expect(200);
    // The provider is told to stop the card being charged again, and the newest card left is the default.
    expect(t.payments.forgotten).toContain(token!.token);
    expect(removed.body.cards.map((x: { last4: string; isDefault: boolean }) => [x.last4, x.isDefault])).toEqual([
      ['2222', true],
      ['1111', false],
    ]);
    await request(t.http).delete(`/v1/payment-methods/cards/${c.id}`).set(customer.headers).expect(404);
    await request(t.http).post(`/v1/payment-methods/cards/${c.id}/default`).set(customer.headers).expect(404);

    // Even if the provider can't be told, the card is gone from Jiffo.
    vi.spyOn(t.payments, 'forgetCard').mockRejectedValueOnce(new Error('ETIMEDOUT'));
    await request(t.http).delete(`/v1/payment-methods/cards/${a.id}`).set(customer.headers).expect(200);
    await request(t.http).delete(`/v1/payment-methods/cards/${b.id}`).set(customer.headers).expect(200);
    expect(await cardsOf(customer)).toEqual([]);

    // A card removed can be added again.
    expect((await addCard(customer, { last4: '3333' })).card).toMatchObject({ last4: '3333', isDefault: true });
  });

  it('takes a card added again with its new expiry, and charges it with the newest token', async () => {
    const customer = await signIn(t, 'customer');
    // Paystack's signature belongs to the card number, so a renewed card with the same number keeps it.
    const old = await addCard(customer, { fingerprint: 'SIG_RENEWED', expMonth: 1, expYear: 2020 });
    expect(old.card).toMatchObject({ expired: true });
    const tokenOf = async (id: string) =>
      (await t.db.select({ token: paymentCards.token }).from(paymentCards).where(eq(paymentCards.id, id)))[0]!.token;
    const before = await tokenOf(old.card.id);
    const renewed = await addCard(customer, {
      fingerprint: 'SIG_RENEWED',
      expMonth: 6,
      expYear: 2031,
      bank: 'New Bank',
    });
    expect(renewed.card).toMatchObject({
      id: old.card.id,
      expMonth: 6,
      expYear: 2031,
      bank: 'New Bank',
      expired: false,
    });
    expect(await cardsOf(customer)).toHaveLength(1);
    expect(await tokenOf(old.card.id)).not.toBe(before);
  });

  it('shows a card that has run out as expired', async () => {
    const customer = await signIn(t, 'customer');
    const { card } = await addCard(customer);
    await t.db.update(paymentCards).set({ expMonth: 1, expYear: 2020 }).where(eq(paymentCards.id, card.id));
    expect((await cardsOf(customer))[0]).toMatchObject({ id: card.id, expired: true });
  });

  it('keeps to five cards, and five checks a day', async () => {
    const customer = await signIn(t, 'customer');
    for (const last4 of ['0001', '0002', '0003', '0004', '0005']) await addCard(customer, { last4 });
    const full = await start(customer).expect(409);
    expect(full.body.error.code).toBe('too_many_cards');

    const other = await signIn(t, 'customer');
    // A repeated tap is the same check, not another.
    const requestId = randomUUID();
    const first = await start(other, { requestId }).expect(201);
    expect((await start(other, { requestId }).expect(201)).body).toEqual(first.body);
    // One the provider couldn't open tried no card, and doesn't count.
    vi.spyOn(t.payments, 'startCardPayment').mockRejectedValueOnce(new Error('ETIMEDOUT'));
    expect((await start(other).expect(503)).body.error.code).toBe('payments_unavailable');
    for (let i = 0; i < 4; i++) await start(other).expect(201);
    const busy = await start(other).expect(429);
    expect(busy.body.error.code).toBe('too_many_card_checks');
    // Checks from yesterday don't count.
    await t.db
      .update(payments)
      .set({ createdAt: new Date(Date.now() - 2 * DAY_MS) })
      .where(eq(payments.userId, other.userId));
    await start(other).expect(201);
  });

  it('follows the card settings admin saves', async () => {
    const owner = await adminAs(t, 'owner');
    const before = (await request(t.http).get('/v1/admin/settings?country=NG').set(owner.headers).expect(200)).body as {
      version: number;
      settings: { limits: Record<string, unknown> };
    };
    const settings = structuredClone(before.settings);
    Object.assign(settings.limits, { cardCheckKobo: 10_000, maxSavedCards: 2, cardChecksPerDay: 3 });
    const saved = await approved(t, 'owner', (h) =>
      request(t.http)
        .post('/v1/admin/settings?country=NG')
        .set(h)
        .send({ basedOn: before.version, settings, note: 'Card limits for a test' }),
    );
    expect(saved.status).toBe(200);
    try {
      // The app says what adding a card costs, and how many it can keep.
      const config = (await request(t.http).get('/v1/config/NG').expect(200)).body;
      expect(config.settings.cards).toEqual({ checkKobo: 10_000, maxSaved: 2 });

      const customer = await signIn(t, 'customer');
      const checkout = vi.spyOn(t.payments, 'startCardPayment');
      const first = await addCard(customer, { last4: '0001' });
      expect(checkout).toHaveBeenLastCalledWith(expect.objectContaining({ amountKobo: 10_000 }));
      expect(await refundOf(first.reference)).toMatchObject({ amountKobo: 10_000 });

      // Two checks open with room for one more card: the first paid saves it, the second is only given back.
      const a = (await start(customer).expect(201)).body.reference as string;
      const b = (await start(customer).expect(201)).body.reference as string;
      await deliverWebhook(t, t.payments.payCard(a, { last4: '0002' })).expect(200);
      await deliverWebhook(t, t.payments.payCard(b, { last4: '0003' })).expect(200);
      expect((await confirm(customer, a).expect(200)).body).toMatchObject({ status: 'saved' });
      expect((await confirm(customer, b).expect(200)).body).toEqual({ status: 'failed', reason: 'too_many_cards' });
      expect(await refundOf(b)).toMatchObject({ amountKobo: 10_000 });
      expect((await cardsOf(customer)).map((c) => c.last4).sort()).toEqual(['0001', '0002']);
      const full = await start(customer).expect(409);
      expect(full.body.error).toMatchObject({ code: 'too_many_cards', message: expect.stringContaining('up to 2') });

      const other = await signIn(t, 'customer');
      for (let i = 0; i < 3; i++) await start(other).expect(201);
      expect((await start(other).expect(429)).body.error.code).toBe('too_many_card_checks');
    } finally {
      await t.db
        .delete(settingsVersions)
        .where(and(eq(settingsVersions.countryCode, 'NG'), gt(settingsVersions.version, before.version)));
    }
  });

  it('is for customers, each with their own cards', async () => {
    const customer = await signIn(t, 'customer');
    const { card, reference } = await addCard(customer);
    const someoneElse = await signIn(t, 'customer');
    await request(t.http).delete(`/v1/payment-methods/cards/${card.id}`).set(someoneElse.headers).expect(404);
    await request(t.http).post(`/v1/payment-methods/cards/${card.id}/default`).set(someoneElse.headers).expect(404);
    expect((await confirm(someoneElse, reference).expect(404)).body.error.code).toBe('card_check_not_found');
    expect(await cardsOf(someoneElse)).toEqual([]);
    await request(t.http).delete('/v1/payment-methods/cards/not-a-uuid').set(customer.headers).expect(404);

    const agent = await signIn(t, 'agent');
    await request(t.http).get('/v1/payment-methods').set(agent.headers).expect(403);
    await start(agent).expect(403);
    await request(t.http).get('/v1/payment-methods').expect(401);
  });

  describe('refunds', () => {
    it("tries again when the provider can't be reached", async () => {
      const customer = await signIn(t, 'customer');
      t.payments.unreachableNextRefund = true;
      const { reference } = await addCard(customer);
      expect(await refundOf(reference)).toMatchObject({ status: 'requested', attempts: 1 });
      expect(atProvider(reference)).toHaveLength(0);

      await t.jobs.run('payments.retry');
      expect(await refundOf(reference)).toMatchObject({ status: 'pending', attempts: 2 });
      expect(atProvider(reference)).toHaveLength(1);
    });

    it('tries again when the provider only says not now', async () => {
      const customer = await signIn(t, 'customer');
      for (const status of [429, 401, 408]) {
        vi.spyOn(t.payments, 'refund').mockRejectedValueOnce(new PaymentsProviderError(status, 'Try again later'));
        const { reference } = await addCard(customer, { last4: `0${status}` });
        expect(await refundOf(reference)).toMatchObject({ status: 'requested', attempts: 1 });
        await t.jobs.run('payments.retry');
        expect(await refundOf(reference)).toMatchObject({ status: 'pending', attempts: 2 });
      }
    });

    it('stops asking when a retry is refused, and has finance check what happened', async () => {
      const customer = await signIn(t, 'customer');
      t.payments.unreachableNextRefund = true;
      const { reference } = await addCard(customer);
      t.payments.rejectNextRefund = 'Transaction is under dispute';
      await t.jobs.run('payments.retry');
      const refund = await refundOf(reference);
      expect(refund).toMatchObject({ status: 'failed', attempts: 2, failureReason: 'Transaction is under dispute' });
      expect((await alerts('refund_unclear')).some((a) => a.data.refundId === refund.id)).toBe(true);
      expect((await alerts('refund_failed')).some((a) => a.data.refundId === refund.id)).toBe(false);

      // Never asked for again by itself: a person decides.
      const asked = vi.spyOn(t.payments, 'refund');
      await t.jobs.run('payments.retry');
      expect(asked).not.toHaveBeenCalled();
      expect(await refundOf(reference)).toMatchObject({ status: 'failed', attempts: 2 });
    });

    it("finds the refund finance makes by hand, even when the provider's news of it is lost", async () => {
      const customer = await signIn(t, 'customer');
      t.payments.rejectNextRefund = 'Transaction has been fully reversed';
      const { reference } = await addCard(customer);
      const refund = await refundOf(reference);
      expect(refund.status).toBe('failed');
      const listed = vi.spyOn(t.payments, 'listRefunds');
      const lookedFor = () => listed.mock.calls.filter(([asked]) => asked.reference === reference).length;
      await t.jobs.run('payments.retry');
      expect(lookedFor()).toBe(1);
      // Looked for only now and then.
      await t.jobs.run('payments.retry');
      expect(lookedFor()).toBe(1);

      const byHand = await t.payments.refund({ reference, amountKobo: 5_000 });
      t.payments.settleRefund(byHand.refundId, 'processed');
      await t.db
        .update(refunds)
        .set({ checkedAt: new Date(Date.now() - DAY_MS) })
        .where(eq(refunds.id, refund.id));
      await t.jobs.run('payments.retry');
      expect(await refundOf(reference)).toMatchObject({ status: 'processed', providerRefundId: byHand.refundId });
      expect(await journal(`refund:${refund.id}`)).toEqual({ refunds_in_transit: 5_000, provider_cash: -5_000 });
    });

    it('keeps going past refunds and checkouts whose provider is no longer set up', async () => {
      const customer = await signIn(t, 'customer');
      const earlier = await signIn(t, 'customer');
      const long = (hours: number) => new Date(Date.now() - hours * HOUR_MS);
      // More checkouts and refunds than one run takes, older than everything else, with a provider whose keys
      // are gone.
      const gone = await t.db
        .insert(payments)
        .values(
          Array.from({ length: 102 }, (_, i) => ({
            userId: earlier.userId,
            countryCode: 'NG',
            provider: 'gone',
            reference: `jc-gone-${randomUUID()}`,
            email: 'gone@customers.jiffoapp.com',
            purpose: 'card_check' as const,
            method: 'checkout' as const,
            amountKobo: 5_000,
            status: i < 51 ? ('pending' as const) : ('failed' as const),
            createdAt: long(10),
          })),
        )
        .returning();
      await t.db.insert(refunds).values(
        gone
          .filter((p) => p.status === 'failed')
          .map((p) => ({
            paymentId: p.id,
            userId: earlier.userId,
            countryCode: 'NG',
            provider: 'gone',
            amountKobo: 5_000,
            reason: 'card_check',
            createdAt: long(10),
          })),
      );
      try {
        t.payments.unreachableNextRefund = true;
        const sent = await addCard(customer);
        const unpaid = (await start(customer).expect(201)).body.reference as string;
        await t.db
          .update(payments)
          .set({ createdAt: long(2) })
          .where(eq(payments.reference, unpaid));
        await t.jobs.run('payments.retry');
        expect(await refundOf(sent.reference)).toMatchObject({ status: 'pending', attempts: 2 });
        expect(await paymentOf(unpaid)).toMatchObject({ status: 'failed', failureReason: 'not_paid' });

        // A checkout with nobody to ask is closed all the same once it is a week old.
        const old = gone.find((p) => p.status === 'pending')!;
        await t.db
          .update(payments)
          .set({ createdAt: new Date(Date.now() - 8 * DAY_MS) })
          .where(eq(payments.id, old.id));
        await t.jobs.run('payments.retry');
        expect(await paymentOf(old.reference)).toMatchObject({ status: 'failed', failureReason: 'not_paid' });
      } finally {
        await t.db.delete(refunds).where(eq(refunds.provider, 'gone'));
        await t.db.delete(payments).where(eq(payments.provider, 'gone'));
      }
    });

    it('never gives the money back twice when an answer is lost', async () => {
      const customer = await signIn(t, 'customer');
      t.payments.loseNextRefundAnswer = true;
      const { reference } = await addCard(customer);
      // The provider has it, but Jiffo never heard back.
      expect(await refundOf(reference)).toMatchObject({ status: 'requested', providerRefundId: null });
      expect(atProvider(reference)).toHaveLength(1);

      // Next time round it is found at the provider, not asked for again.
      const asked = vi.spyOn(t.payments, 'refund');
      await t.jobs.run('payments.retry');
      expect(asked).not.toHaveBeenCalled();
      const [made] = [...t.payments.refunds].filter(([, r]) => r.reference === reference);
      expect(await refundOf(reference)).toMatchObject({ status: 'pending', providerRefundId: made![0] });
      expect(atProvider(reference)).toHaveLength(1);
    });

    it('hands a refused refund to finance, and picks up the one they make by hand', async () => {
      const customer = await signIn(t, 'customer');
      t.payments.rejectNextRefund = 'Transaction has been fully reversed';
      const { reference } = await addCard(customer);
      const refund = await refundOf(reference);
      expect(refund).toMatchObject({ status: 'failed', failureReason: 'Transaction has been fully reversed' });
      expect((await alerts('refund_failed')).some((a) => a.data.refundId === refund.id)).toBe(true);
      // Still owed to the customer: nothing moved in the ledger.
      expect(await journal(`refund:${refund.id}`)).toEqual({});

      // Finance refunds it in the provider's dashboard; the provider's news of it closes it here too.
      const byHand = await t.payments.refund({ reference, amountKobo: 5_000 });
      await deliverWebhook(t, t.payments.settleRefund(byHand.refundId, 'processed')).expect(200);
      expect(await refundOf(reference)).toMatchObject({ status: 'processed', providerRefundId: byHand.refundId });
      expect(await journal(`refund:${refund.id}`)).toEqual({ refunds_in_transit: 5_000, provider_cash: -5_000 });
    });

    it("flags at once a refund that waits for the customer's bank account, and closes it once it goes back", async () => {
      const customer = await signIn(t, 'customer');
      const { reference } = await addCard(customer);
      const refund = await refundOf(reference);
      // Paystack can't tell where the money came from, and holds the refund until someone gives it an account.
      await deliverWebhook(t, t.payments.settleRefund(refund.providerRefundId!, 'needs-attention')).expect(200);
      expect(await refundOf(reference)).toMatchObject({ status: 'pending' });
      const [flagged] = (await alerts('refund_needs_account')).filter((a) => a.data.refundId === refund.id);
      expect(flagged).toMatchObject({ data: { reference, paymentId: refund.paymentId } });
      expect(flagged!.message).toMatch(/bank account/);
      // Once support has entered it and the money is back, it closes as any other, and so does the alert.
      await deliverWebhook(t, t.payments.settleRefund(refund.providerRefundId!, 'processed')).expect(200);
      expect(await refundOf(reference)).toMatchObject({ status: 'processed' });
      expect((await alerts('refund_needs_account')).filter((a) => a.data.refundId === refund.id)).toEqual([]);
    });

    it('follows a refund whose news never comes, and flags one that takes too long', async () => {
      const customer = await signIn(t, 'customer');
      const done = await addCard(customer);
      const slow = await addCard(customer, { last4: '9999' });
      const refund = await refundOf(done.reference);
      // Back with the customer, but the webhook is lost.
      t.payments.settleRefund(refund.providerRefundId!, 'processed');
      await t.jobs.run('payments.retry');
      expect(await refundOf(done.reference)).toMatchObject({ status: 'processed' });

      // Asked about again only now and then while it is on its way.
      const checked = vi.spyOn(t.payments, 'verifyRefund');
      await t.jobs.run('payments.retry');
      expect(checked).not.toHaveBeenCalled();

      const late = await refundOf(slow.reference);
      await t.db
        .update(refunds)
        .set({ sentAt: new Date(Date.now() - 15 * DAY_MS), checkedAt: new Date(Date.now() - DAY_MS) })
        .where(eq(refunds.id, late.id));
      await t.jobs.run('payments.retry');
      expect(checked).toHaveBeenCalledWith(late.providerRefundId);
      expect((await alerts('refund_slow')).some((a) => a.data.refundId === late.id)).toBe(true);
    });

    it('counts a refund the provider has taken, but not yet given back, as money on its way', async () => {
      const customer = await signIn(t, 'customer');
      const reconciliation = t.app.get(ReconciliationService);
      const before = (await reconciliation.inTransit('NG')).refundsKobo;
      t.payments.unreachableNextRefund = true;
      const { reference } = await addCard(customer);
      // Not yet with the provider: still in its balance, so not on its way.
      expect((await reconciliation.inTransit('NG')).refundsKobo).toBe(before);
      await t.jobs.run('payments.retry');
      expect((await reconciliation.inTransit('NG')).refundsKobo).toBe(before + 5_000);
      const refund = await refundOf(reference);
      await deliverWebhook(t, t.payments.settleRefund(refund.providerRefundId!, 'processed')).expect(200);
      expect((await reconciliation.inTransit('NG')).refundsKobo).toBe(before);
    });
  });

  it('closes a check nobody paid, an hour on', async () => {
    const customer = await signIn(t, 'customer');
    const { reference } = (await start(customer).expect(201)).body;
    await t.jobs.run('payments.retry');
    expect((await paymentOf(reference)).status).toBe('pending');
    await t.db
      .update(payments)
      .set({ createdAt: new Date(Date.now() - 2 * HOUR_MS) })
      .where(and(eq(payments.reference, reference)));
    await t.jobs.run('payments.retry');
    expect(await paymentOf(reference)).toMatchObject({ status: 'failed', failureReason: 'not_paid' });
    expect((await confirm(customer, reference).expect(200)).body).toEqual({ status: 'failed', reason: 'not_paid' });
  });
});

describe('the way back from the checkout', () => {
  it('is the customer app, or its web build on this machine outside production', () => {
    expect(returnAllowed('jiffo://payment-done', true)).toBe(true);
    expect(returnAllowed('http://localhost:8081/payment-done', false)).toBe(true);
    expect(returnAllowed('http://127.0.0.1:8765/payment-done', false)).toBe(true);
    expect(returnAllowed('http://localhost:8081/payment-done', true)).toBe(false);
    for (const url of [
      'https://localhost/payment-done',
      'http://localhost.evil.example/payment-done',
      'http://evil.example/payment-done',
      'exp://192.168.1.4:8081/--/payment-done',
      'jiffo-agent://payment-done',
      '//evil.example',
      'not a url',
    ]) {
      expect(returnAllowed(url, false), url).toBe(false);
    }
  });
});
