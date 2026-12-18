import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { errands, paymentCards, payments } from '../src/db/schema';
import {
  act,
  adminAs,
  balanceOf,
  createErrand,
  createTestApp,
  moneyProbes,
  photo,
  savedCard,
  signIn,
  type Person,
  type TestApp,
} from './helpers';

/** Fee 250,000 kobo; service fee 10% = 25,000. */
const FEE = 250_000;
const HELD = 275_000;
/** What the fake provider keeps of a payment: 1.5%. */
const feeOf = (kobo: number) => Math.floor((kobo * 150) / 10_000);
const MINUTE_MS = 60_000;

/**
 * Customers pay for errands with a saved card, the way Uber and Glovo charge theirs: nothing is taken until an
 * agent accepts, money paid stays with the errand while it runs, and whatever isn't used goes back to the card.
 */
describe('errands paid with a saved card', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    t.payments.nextCharge = 'success';
  });
  afterAll(() => t.close());

  const { trialBalance, paymentsFor, refundsFor, paidFor, heldFor, journal } = moneyProbes(() => t);
  const errandRow = async (id: string) => (await t.db.select().from(errands).where(eq(errands.id, id)))[0]!;
  const pay = (who: Person, errandId: string, body: Record<string, unknown> = {}) =>
    request(t.http).post(`/v1/errands/${errandId}/pay`).set(who.headers).send(body);
  const confirmPayment = (who: Person, errandId: string, reference: string) =>
    request(t.http).post(`/v1/errands/${errandId}/payments/confirm`).set(who.headers).send({ reference });
  /** Registers a push token for the person, and returns the titles sent to it. */
  async function pushes(who: Person) {
    const token = `card-errands-push-${who.userId}`;
    await request(t.http).put('/v1/devices/current/push-token').set(who.headers).send({ token }).expect(204);
    return () => t.push.sent.filter((p) => p.token === token).map((p) => p.title);
  }

  /** A customer with a saved card, and an errand sent to be paid with it. */
  async function sent(overrides: Record<string, unknown> = {}) {
    const customer = await signIn(t, 'customer');
    const card = await savedCard(t, customer);
    const errand = await createErrand(t, customer, { payWith: 'card', cardId: card.id, ...overrides });
    return { customer, card, errand };
  }
  async function underway(overrides: Record<string, unknown> = {}) {
    const ready = await sent(overrides);
    const agent = await signIn(t, 'agent');
    await act(t, agent, ready.errand.id, 'accept');
    return { ...ready, agent };
  }
  async function handOver(customer: Person, agent: Person, errandId: string) {
    await act(t, agent, errandId, 'mark_delivered');
    const { pin } = (await request(t.http).get(`/v1/errands/${errandId}/pin`).set(customer.headers).expect(200)).body;
    await act(t, agent, errandId, 'confirm_pin', { pin });
  }

  it('charges the card only when an agent accepts, and pays the agent from it as usual', async () => {
    const { customer, card, errand } = await sent();
    // Nothing is taken until an agent accepts.
    expect(await paymentsFor(errand.id)).toEqual([]);
    expect(await errandRow(errand.id)).toMatchObject({ payWith: 'card', cardId: card.id });

    const agent = await signIn(t, 'agent');
    const charge = vi.spyOn(t.payments, 'chargeCard');
    await act(t, agent, errand.id, 'accept');
    expect(charge).toHaveBeenCalledTimes(1);
    expect(charge).toHaveBeenCalledWith({
      reference: expect.stringMatching(/^je-/),
      amountKobo: HELD,
      token: expect.stringMatching(/^AUTH_fake_/),
      email: `${customer.userId}@customers.jiffoapp.com`,
    });
    const [paid] = await paymentsFor(errand.id);
    expect(paid).toMatchObject({
      purpose: 'errand',
      method: 'card',
      status: 'succeeded',
      amountKobo: HELD,
      paidKobo: HELD,
      cardId: card.id,
    });
    expect(await journal(`payment:${paid!.id}`)).toEqual({
      provider_cash: HELD - feeOf(HELD),
      provider_fees: feeOf(HELD),
      errand_paid: -HELD,
    });
    expect(await paidFor(errand.id)).toBe(0);
    expect(await heldFor(errand.id)).toEqual({ feeKobo: HELD, itemsKobo: 0 });

    await act(t, agent, errand.id, 'start');
    await handOver(customer, agent, errand.id);
    expect((await errandRow(errand.id)).status).toBe('completed');
    expect((await balanceOf(t, agent)).heldKobo + (await balanceOf(t, agent)).availableKobo).toBeGreaterThan(0);
    expect(await refundsFor(errand.id)).toEqual([]);
    expect(await trialBalance()).toBe(0);
  });

  it('gives the money back to the card when the customer cancels', async () => {
    const { customer, errand } = await underway();
    await act(t, customer, errand.id, 'cancel', { reason: 'Changed my mind' });
    const [paid] = await paymentsFor(errand.id);
    expect(await refundsFor(errand.id)).toEqual([
      expect.objectContaining({ paymentId: paid!.id, amountKobo: HELD, reason: 'errand', status: 'requested' }),
    ]);
    expect(await heldFor(errand.id)).toEqual({ feeKobo: 0, itemsKobo: 0 });
    expect(await paidFor(errand.id)).toBe(0);

    await t.jobs.run('payments.retry');
    expect(await refundsFor(errand.id)).toEqual([expect.objectContaining({ status: 'pending' })]);
    expect([...t.payments.refunds.values()].filter((r) => r.reference === paid!.reference)).toEqual([
      expect.objectContaining({ amountKobo: HELD }),
    ]);
    expect(await trialBalance()).toBe(0);
  });

  it('keeps the money with the errand when its agent leaves, and charges only what is missing', async () => {
    const { customer, errand, agent } = await underway();
    await act(t, agent, errand.id, 'withdraw');
    expect((await errandRow(errand.id)).status).toBe('requested');
    expect(await paidFor(errand.id)).toBe(HELD);
    expect(await refundsFor(errand.id)).toEqual([]);

    // Nobody takes it at that price, so the customer raises it: their card covers it, whatever the wallet holds.
    await act(t, customer, errand.id, 'raise_fee', { amountKobo: 300_000 });
    const next = await signIn(t, 'agent');
    const charge = vi.spyOn(t.payments, 'chargeCard');
    await act(t, next, errand.id, 'accept');
    expect(charge).toHaveBeenCalledWith(expect.objectContaining({ amountKobo: 330_000 - HELD }));
    expect((await paymentsFor(errand.id)).map((p) => p.amountKobo)).toEqual([HELD, 330_000 - HELD]);
    expect(await heldFor(errand.id)).toEqual({ feeKobo: 330_000, itemsKobo: 0 });
    expect(await paidFor(errand.id)).toBe(0);
    expect(await trialBalance()).toBe(0);
  });

  it('takes the errand off the board when the card is declined, and sends it again once paid', async () => {
    const { customer, card, errand } = await sent();
    const pushed = await pushes(customer);
    const agent = await signIn(t, 'agent');
    t.payments.nextCharge = 'declined';
    const refused = await act(t, agent, errand.id, 'accept', {}, 409);
    expect(refused.error.code).toBe('customer_payment_failed');
    expect((await errandRow(errand.id)).status).toBe('awaiting_payment');
    expect((await paymentsFor(errand.id))[0]).toMatchObject({ status: 'failed', failureReason: 'declined' });
    expect(pushed()).toContain('Your card was declined');
    // Off the board until it is paid.
    const other = await signIn(t, 'agent');
    expect((await act(t, other, errand.id, 'accept', {}, 404)).error.code).toBe('errand_not_found');

    // A card that waits on the customer's bank can't be confirmed with nobody there either.
    const second = await savedCard(t, customer, { last4: '1111' });
    const shown = (await request(t.http).get(`/v1/errands/${errand.id}`).set(customer.headers).expect(200)).body;
    expect(shown).toMatchObject({ status: 'awaiting_payment', payWith: 'card', card: { id: card.id, last4: '4081' } });
    expect(shown.allowedEvents).toContain('cancel');

    // The customer pays with another card, which the errand keeps for anything else it needs.
    const paid = await pay(customer, errand.id, { cardId: second.id }).expect(200);
    expect(paid.body).toMatchObject({ status: 'requested', card: { id: second.id, last4: '1111' } });
    expect(await paidFor(errand.id)).toBe(HELD);
    const charge = vi.spyOn(t.payments, 'chargeCard');
    await act(t, agent, errand.id, 'accept');
    expect(charge).not.toHaveBeenCalled();
    expect(await heldFor(errand.id)).toEqual({ feeKobo: HELD, itemsKobo: 0 });
    expect(await trialBalance()).toBe(0);
  });

  it("doesn't charge a card that waits on its bank when the customer isn't there", async () => {
    const { errand } = await sent();
    const agent = await signIn(t, 'agent');
    t.payments.nextCharge = 'needs_action';
    expect((await act(t, agent, errand.id, 'accept', {}, 409)).error.code).toBe('customer_payment_failed');
    expect((await errandRow(errand.id)).status).toBe('awaiting_payment');
    expect((await paymentsFor(errand.id))[0]).toMatchObject({ status: 'failed', failureReason: 'needs_action' });
  });

  it("waits for the customer's bank when it asks them to confirm a payment", async () => {
    const { customer, card, errand } = await sent();
    t.payments.nextCharge = 'declined';
    await act(t, await signIn(t, 'agent'), errand.id, 'accept', {}, 409);

    t.payments.nextCharge = 'needs_action';
    const asked = await pay(customer, errand.id, { cardId: card.id }).expect(409);
    expect(asked.body.error).toMatchObject({
      code: 'payment_action_required',
      reference: expect.stringMatching(/^je-/),
      actionUrl: expect.stringContaining('checkout.fake.test'),
    });
    const { reference } = asked.body.error as { reference: string };
    // Asked again meanwhile: the same payment waits, and nothing more is charged.
    const charge = vi.spyOn(t.payments, 'chargeCard');
    const again = await pay(customer, errand.id, { cardId: card.id }).expect(409);
    expect(again.body.error).toMatchObject({ code: 'payment_action_required', reference });
    expect(charge).not.toHaveBeenCalled();
    expect((await confirmPayment(customer, errand.id, reference).expect(200)).body).toEqual({ status: 'pending' });

    t.payments.authorizeCharge(reference);
    expect((await confirmPayment(customer, errand.id, reference).expect(200)).body).toEqual({ status: 'paid' });
    expect((await errandRow(errand.id)).status).toBe('requested');
    expect(await paidFor(errand.id)).toBe(HELD);
  });

  it('charges the difference for a higher price the customer accepts, and gives back what a lower one leaves', async () => {
    const { customer, errand, agent } = await underway();
    await act(t, agent, errand.id, 'send_offer', { amountKobo: 300_000 });
    const charge = vi.spyOn(t.payments, 'chargeCard');
    await act(t, customer, errand.id, 'accept_offer');
    expect(charge).toHaveBeenCalledWith(expect.objectContaining({ amountKobo: 330_000 - HELD }));
    expect(await heldFor(errand.id)).toEqual({ feeKobo: 330_000, itemsKobo: 0 });

    await act(t, agent, errand.id, 'send_offer', { amountKobo: 200_000 });
    await act(t, customer, errand.id, 'accept_offer');
    expect(charge).toHaveBeenCalledTimes(1);
    expect(await heldFor(errand.id)).toEqual({ feeKobo: 220_000, itemsKobo: 0 });
    expect(await paidFor(errand.id)).toBe(110_000);

    await act(t, agent, errand.id, 'start');
    await handOver(customer, agent, errand.id);
    // What was paid and not used goes back, from the newest payment first.
    const [first, second] = await paymentsFor(errand.id);
    const back = await refundsFor(errand.id);
    expect(back.map((r) => [r.paymentId, r.amountKobo]).sort()).toEqual(
      [
        [second!.id, 55_000],
        [first!.id, 55_000],
      ].sort(),
    );
    expect(await paidFor(errand.id)).toBe(0);
    expect(await trialBalance()).toBe(0);
  });

  it("keeps the old price when the customer's card turns down a higher one", async () => {
    const { customer, errand, agent } = await underway();
    await act(t, agent, errand.id, 'send_offer', { amountKobo: 300_000 });
    t.payments.nextCharge = 'declined';
    const refused = await act(t, customer, errand.id, 'accept_offer', {}, 409);
    expect(refused.error.code).toBe('card_declined');
    expect(await errandRow(errand.id)).toMatchObject({ status: 'accepted', feeKobo: FEE });
    expect(await heldFor(errand.id)).toEqual({ feeKobo: HELD, itemsKobo: 0 });
    // The new price still waits for an answer.
    await act(t, customer, errand.id, 'decline_offer');
  });

  it('charges the item amount when the customer locks it', async () => {
    const { customer, errand, agent } = await underway({ categoryKey: 'groceries' });
    await act(t, agent, errand.id, 'start');
    await act(t, agent, errand.id, 'send_item_amount', {
      amountKobo: 500_000,
      photos: [await photo(t, agent, errand.id, 'receipt')],
    });

    t.payments.nextCharge = 'declined';
    expect((await act(t, customer, errand.id, 'lock_item_amount', {}, 409)).error.code).toBe('card_declined');
    expect((await errandRow(errand.id)).status).toBe('item_pending');

    // The bank asks the customer to confirm: done, the lock goes through without charging again.
    t.payments.nextCharge = 'needs_action';
    const asked = await act(t, customer, errand.id, 'lock_item_amount', {}, 409);
    expect(asked.error.code).toBe('payment_action_required');
    t.payments.authorizeCharge(asked.error.reference);
    expect((await confirmPayment(customer, errand.id, asked.error.reference).expect(200)).body).toEqual({
      status: 'paid',
    });
    const charge = vi.spyOn(t.payments, 'chargeCard');
    await act(t, customer, errand.id, 'lock_item_amount');
    expect(charge).not.toHaveBeenCalled();
    expect(await heldFor(errand.id)).toEqual({ feeKobo: HELD, itemsKobo: 500_000 });

    const before = (await balanceOf(t, agent)).availableKobo;
    await handOver(customer, agent, errand.id);
    expect((await balanceOf(t, agent)).availableKobo - before).toBeGreaterThanOrEqual(500_000);
    expect(await trialBalance()).toBe(0);
  });

  it('takes a tip by card', async () => {
    const { customer, errand, agent } = await underway();
    await act(t, agent, errand.id, 'start');
    await handOver(customer, agent, errand.id);
    const charge = vi.spyOn(t.payments, 'chargeCard');
    const agentBefore = await balanceOf(t, agent);
    await request(t.http)
      .post(`/v1/errands/${errand.id}/tip`)
      .set(customer.headers)
      .send({ amountKobo: 50_000 })
      .expect(201);
    expect(charge).toHaveBeenCalledWith(expect.objectContaining({ amountKobo: 50_000 }));
    const agentAfter = await balanceOf(t, agent);
    expect(agentAfter.availableKobo + agentAfter.heldKobo - agentBefore.availableKobo - agentBefore.heldKobo).toBe(
      50_000,
    );
    const tipped = await request(t.http)
      .post(`/v1/errands/${errand.id}/tip`)
      .set(customer.headers)
      .send({ amountKobo: 50_000 })
      .expect(409);
    expect(tipped.body.error.code).toBe('already_tipped');
    expect(charge).toHaveBeenCalledTimes(1);
    expect(await refundsFor(errand.id)).toEqual([]);
    expect(await trialBalance()).toBe(0);
  });

  it('asks the bank afresh for a different tip, rather than the one it waits on', async () => {
    const { customer, errand, agent } = await underway();
    await act(t, agent, errand.id, 'start');
    await handOver(customer, agent, errand.id);
    const tip = (amountKobo: number, status: number) =>
      request(t.http).post(`/v1/errands/${errand.id}/tip`).set(customer.headers).send({ amountKobo }).expect(status);

    t.payments.nextCharge = 'needs_action';
    const first = (await tip(50_000, 409)).body.error;
    expect(first.code).toBe('payment_action_required');
    // The customer backs out of the bank's page and picks a bigger tip: a new charge for it, not the old page.
    t.payments.nextCharge = 'needs_action';
    const second = (await tip(100_000, 409)).body.error;
    expect(second.reference).not.toBe(first.reference);
    const [old] = await t.db.select().from(payments).where(eq(payments.reference, first.reference));
    expect(old).toMatchObject({ status: 'failed', failureReason: 'replaced' });
    // Asked again for the same tip, the page it waits on comes back.
    expect((await tip(100_000, 409)).body.error.reference).toBe(second.reference);

    const agentBefore = await balanceOf(t, agent);
    t.payments.authorizeCharge(second.reference);
    expect((await confirmPayment(customer, errand.id, second.reference).expect(200)).body).toEqual({ status: 'paid' });
    const agentAfter = await balanceOf(t, agent);
    expect(agentAfter.availableKobo + agentAfter.heldKobo - agentBefore.availableKobo - agentBefore.heldKobo).toBe(
      100_000,
    );
    expect(await trialBalance()).toBe(0);
  });

  it("pays only with the customer's own card, still saved and in date", async () => {
    const customer = await signIn(t, 'customer');
    const someoneElse = await signIn(t, 'customer');
    const theirs = await savedCard(t, someoneElse);
    const send = (body: Record<string, unknown>) =>
      request(t.http)
        .post('/v1/errands')
        .set(customer.headers)
        .send({
          categoryKey: 'parcel',
          description: 'Pick up a parcel from the front desk',
          feeKobo: FEE,
          stops: [
            { kind: 'pickup', address: 'Admiralty Way, Lekki Phase 1, Lagos', lat: 6.4474, lng: 3.4723 },
            { kind: 'dropoff', address: 'Adeola Odeku St, Victoria Island, Lagos', lat: 6.4311, lng: 3.4158 },
          ],
          ...body,
        });
    expect((await send({ payWith: 'card', cardId: theirs.id }).expect(404)).body.error.code).toBe('card_not_found');
    // Without a card named, the default one; without any card, there is nothing to pay with.
    expect((await send({ payWith: 'card' }).expect(409)).body.error.code).toBe('no_card');

    const mine = await savedCard(t, customer, { last4: '2222' });
    const fallback = await send({ payWith: 'card' }).expect(201);
    expect(fallback.body.card).toMatchObject({ id: mine.id });
    await t.db.update(paymentCards).set({ expMonth: 1, expYear: 2020 }).where(eq(paymentCards.id, mine.id));
    expect((await send({ payWith: 'card', cardId: mine.id }).expect(409)).body.error.code).toBe('card_expired');
    await request(t.http).delete(`/v1/payment-methods/cards/${mine.id}`).set(customer.headers).expect(200);
    expect((await send({ payWith: 'card', cardId: mine.id }).expect(404)).body.error.code).toBe('card_not_found');
  });

  it('gives back a payment that lands after the errand ended', async () => {
    const { customer, errand } = await sent();
    const agent = await signIn(t, 'agent');
    // Taken at the provider, but the answer is lost: the agent is told to try again shortly.
    t.payments.nextCharge = 'lost';
    expect((await act(t, agent, errand.id, 'accept', {}, 503)).error.code).toBe('payments_unavailable');
    expect((await errandRow(errand.id)).status).toBe('requested');
    // While that payment is unclear, nobody else's accept charges the card again.
    const charge = vi.spyOn(t.payments, 'chargeCard');
    expect((await act(t, await signIn(t, 'agent'), errand.id, 'accept', {}, 409)).error.code).toBe('errand_being_paid');
    expect(charge).not.toHaveBeenCalled();

    await act(t, customer, errand.id, 'cancel', { reason: 'Took too long' });
    const [paid] = await paymentsFor(errand.id);
    await t.db
      .update(payments)
      .set({ createdAt: new Date(Date.now() - 5 * MINUTE_MS) })
      .where(eq(payments.id, paid!.id));
    await t.jobs.run('payments.retry');
    expect((await paymentsFor(errand.id))[0]).toMatchObject({ status: 'succeeded' });
    expect(await refundsFor(errand.id)).toEqual([expect.objectContaining({ amountKobo: HELD })]);
    expect(await paidFor(errand.id)).toBe(0);
    expect(await trialBalance()).toBe(0);
  });

  it('tells an agent who loses the race to accept that it was taken, while the card is charged for the winner', async () => {
    const { errand } = await sent();
    const [first, second] = [await signIn(t, 'agent'), await signIn(t, 'agent')];
    // The first agent's accept is with the provider, its answer not back yet.
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const charge = t.payments.chargeCard.bind(t.payments);
    vi.spyOn(t.payments, 'chargeCard').mockImplementationOnce(async (input) => {
      await answered;
      return charge(input);
    });
    const winning = act(t, first, errand.id, 'accept');
    await expect.poll(async () => (await paymentsFor(errand.id)).length).toBe(1);
    // The first to be paid for wins (docs/matching.md, M7): the other is told at once, and nothing is charged for them.
    expect((await act(t, second, errand.id, 'accept', {}, 409)).error.code).toBe('errand_taken');
    // The same agent tapping again (or their app asking again) is told it is being paid for: it may well be theirs.
    expect((await act(t, first, errand.id, 'accept', {}, 409)).error.code).toBe('errand_being_paid');
    answer();
    await winning;
    expect(await errandRow(errand.id)).toMatchObject({ status: 'accepted', agentId: first.userId });
    expect((await paymentsFor(errand.id)).map((p) => p.status)).toEqual(['succeeded']);

    // A charge whose answer was never marked lost (the server stopped mid-way, say) isn't on its way after a minute:
    // the errand is being paid, and is still there to take once the payments run knows how it went.
    const other = await sent();
    const [stuck] = await t.db
      .insert(payments)
      .values({
        userId: other.customer.userId,
        countryCode: 'NG',
        provider: t.payments.name,
        reference: `je-${randomUUID()}`,
        email: `${other.customer.userId}@customers.jiffoapp.com`,
        purpose: 'errand',
        method: 'card',
        amountKobo: HELD,
        errandId: other.errand.id,
        cardId: other.card.id,
        createdAt: new Date(Date.now() - 2 * MINUTE_MS),
      })
      .returning();
    expect((await act(t, await signIn(t, 'agent'), other.errand.id, 'accept', {}, 409)).error.code).toBe(
      'errand_being_paid',
    );
    await t.db.update(payments).set({ status: 'failed', completedAt: new Date() }).where(eq(payments.id, stuck!.id));
  });

  it('closes an errand nobody paid for, after the wait', async () => {
    const { errand } = await sent();
    t.payments.nextCharge = 'declined';
    await act(t, await signIn(t, 'agent'), errand.id, 'accept', {}, 409);
    await t.timers.fireWhere((job) => job.errandId === errand.id && job.event === 'payment_timeout');
    expect((await errandRow(errand.id)).status).toBe('expired');
    expect(await refundsFor(errand.id)).toEqual([]);
  });

  it('closes an errand waiting for payment when support suspends its customer', async () => {
    const { customer, errand } = await sent();
    t.payments.nextCharge = 'declined';
    await act(t, await signIn(t, 'agent'), errand.id, 'accept', {}, 409);
    expect((await errandRow(errand.id)).status).toBe('awaiting_payment');
    const ops = await adminAs(t, 'operations');
    // It has no agent and holds nothing: waiting, like an errand still looking for an agent.
    await request(t.http)
      .post(`/v1/admin/people/${customer.userId}/suspend`)
      .set(ops.headers)
      .send({ note: 'Chargeback fraud' })
      .expect(200);
    expect((await errandRow(errand.id)).status).toBe('cancelled');
    expect(await trialBalance()).toBe(0);
  });

  it('pays with another card from then on, once the customer picks one', async () => {
    const { customer, errand, agent } = await underway({ categoryKey: 'groceries' });
    await act(t, agent, errand.id, 'start');
    await act(t, agent, errand.id, 'send_item_amount', {
      amountKobo: 500_000,
      photos: [await photo(t, agent, errand.id, 'receipt')],
    });
    t.payments.nextCharge = 'declined';
    expect((await act(t, customer, errand.id, 'lock_item_amount', {}, 409)).error.code).toBe('card_declined');

    const other = await savedCard(t, customer, { last4: '1111', fingerprint: 'SIG_other_card' });
    const useCard = (who: Person, cardId: string) =>
      request(t.http).put(`/v1/errands/${errand.id}/card`).set(who.headers).send({ cardId });
    // Only its customer, and only one of their own cards.
    expect((await useCard(agent, other.id).expect(403)).body.error).toBeDefined();
    const stranger = await signIn(t, 'customer');
    expect((await useCard(stranger, other.id).expect(404)).body.error.code).toBe('errand_not_found');
    expect((await useCard(customer, (await savedCard(t, stranger)).id).expect(404)).body.error.code).toBe(
      'card_not_found',
    );

    const changed = (await useCard(customer, other.id).expect(200)).body;
    expect(changed.card).toMatchObject({ id: other.id, last4: '1111' });
    const charge = vi.spyOn(t.payments, 'chargeCard');
    await act(t, customer, errand.id, 'lock_item_amount');
    const [token] = await t.db
      .select({ token: paymentCards.token })
      .from(paymentCards)
      .where(eq(paymentCards.id, other.id));
    expect(charge).toHaveBeenCalledWith(expect.objectContaining({ token: token!.token, amountKobo: 500_000 }));

    await handOver(customer, agent, errand.id);
    expect(await trialBalance()).toBe(0);
  });

  it('tips with another card when the errand’s own is gone', async () => {
    const { customer, errand, agent, card } = await underway();
    await act(t, agent, errand.id, 'start');
    await handOver(customer, agent, errand.id);
    await request(t.http).delete(`/v1/payment-methods/cards/${card.id}`).set(customer.headers).expect(200);
    const tip = () =>
      request(t.http).post(`/v1/errands/${errand.id}/tip`).set(customer.headers).send({ amountKobo: 50_000 });
    expect((await tip().expect(409)).body.error).toMatchObject({ code: 'card_declined', reason: 'card_removed' });

    // Completed, it still takes another card, for the tip.
    const other = await savedCard(t, customer, { last4: '2222', fingerprint: 'SIG_tip_card' });
    await request(t.http)
      .put(`/v1/errands/${errand.id}/card`)
      .set(customer.headers)
      .send({ cardId: other.id })
      .expect(200);
    const charge = vi.spyOn(t.payments, 'chargeCard');
    await tip().expect(201);
    const [{ token }] = (await t.db
      .select({ token: paymentCards.token })
      .from(paymentCards)
      .where(eq(paymentCards.id, other.id))) as [{ token: string }];
    expect(charge).toHaveBeenCalledWith(expect.objectContaining({ token, amountKobo: 50_000 }));

    // One that was cancelled takes no new card: nothing more is ever charged on it.
    const cancelled = await createErrand(t, customer, { payWith: 'card', cardId: other.id });
    await act(t, customer, cancelled.id, 'cancel', { reason: 'Changed my mind' });
    expect(
      (
        await request(t.http)
          .put(`/v1/errands/${cancelled.id}/card`)
          .set(customer.headers)
          .send({ cardId: other.id })
          .expect(409)
      ).body.error.code,
    ).toBe('errand_ended');
    expect(await trialBalance()).toBe(0);
  });

  it("doesn't switch an errand paid from the bank to a card", async () => {
    const customer = await signIn(t, 'customer');
    const card = await savedCard(t, customer);
    const errand = await createErrand(t, customer, { payWith: 'transfer' });
    const refused = await request(t.http)
      .put(`/v1/errands/${errand.id}/card`)
      .set(customer.headers)
      .send({ cardId: card.id })
      .expect(409);
    expect(refused.body.error).toMatchObject({ code: 'not_paid_by_card', message: "This errand isn't paid by card" });
  });

  it('lets support charge the card for items bought but never locked', async () => {
    const { errand, agent } = await underway({ categoryKey: 'groceries' });
    await act(t, agent, errand.id, 'start');
    await act(t, agent, errand.id, 'send_item_amount', {
      amountKobo: 900_000,
      photos: [await photo(t, agent, errand.id, 'receipt')],
    });
    await t.timers.fireWhere((job) => job.errandId === errand.id && job.event === 'item_lock_timeout');
    expect((await errandRow(errand.id)).status).toBe('disputed');

    const ops = await adminAs(t, 'operations');
    // Support sees how it is paid, and what its card has paid toward it, kept as the errand's own money.
    const shown = (await request(t.http).get(`/v1/admin/errands/${errand.id}`).set(ops.headers).expect(200)).body;
    expect(shown.errand.payWith).toBe('card');
    expect(shown.money).toMatchObject({ card: { brand: 'visa', last4: '4081' }, paidKobo: 0, heldFeeKobo: HELD });
    const paidPostings = (shown.money.journal as Array<{ postings: Array<{ account: string; owner: string }> }>)
      .flatMap((j) => j.postings)
      .filter((p) => p.account === 'errand_paid');
    expect(paidPostings.length).toBeGreaterThan(0);
    expect(paidPostings.every((p) => p.owner === 'errand')).toBe(true);

    const settle = async (chargeCustomerKobo: number) =>
      request(t.http)
        .post(`/v1/admin/errands/${errand.id}/actions`)
        .set(ops.headers)
        .send({
          event: 'resolve_complete',
          version: (await errandRow(errand.id)).version,
          note: 'Customer stopped answering after the receipt',
          split: { agentKobo: 200_000, jiffoKobo: 50_000, itemsToAgentKobo: 0, chargeCustomerKobo },
        });
    t.payments.nextCharge = 'declined';
    expect((await settle(900_000)).body.error.code).toBe('card_declined');
    expect((await errandRow(errand.id)).status).toBe('disputed');

    const before = (await balanceOf(t, agent)).availableKobo;
    const charge = vi.spyOn(t.payments, 'chargeCard');
    expect((await settle(900_000)).status).toBe(200);
    expect((await balanceOf(t, agent)).availableKobo - before).toBe(900_000);
    // The fee left over for the customer is taken off what their card is charged, rather than given back.
    expect(charge).toHaveBeenCalledWith(expect.objectContaining({ amountKobo: 900_000 - (HELD - 250_000) }));
    expect(await refundsFor(errand.id)).toEqual([]);
    expect(await paidFor(errand.id)).toBe(0);
    expect(await trialBalance()).toBe(0);
  });

  it("is the customer's own errand to pay", async () => {
    const { errand, card } = await sent();
    t.payments.nextCharge = 'declined';
    await act(t, await signIn(t, 'agent'), errand.id, 'accept', {}, 409);
    const someoneElse = await signIn(t, 'customer');
    expect((await pay(someoneElse, errand.id, { cardId: card.id }).expect(404)).body.error.code).toBe(
      'errand_not_found',
    );
    expect((await confirmPayment(someoneElse, errand.id, 'je-nothing').expect(404)).body.error.code).toBe(
      'errand_not_found',
    );
    await pay(await signIn(t, 'agent'), errand.id, { cardId: card.id }).expect(403);
    await request(t.http).post(`/v1/errands/${errand.id}/pay`).send({ cardId: card.id }).expect(401);
  });
});
