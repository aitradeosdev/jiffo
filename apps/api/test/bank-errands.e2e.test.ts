import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { errandEvents, errands, journalEntries, ledgerAccounts, payments, postings, refunds } from '../src/db/schema';
import { LedgerService } from '../src/money/ledger.service';
import { RealtimeGateway } from '../src/realtime/realtime.gateway';
import { WalletService } from '../src/money/wallet.service';
import {
  act,
  adminAs,
  balanceOf,
  createErrand,
  createTestApp,
  deliverWebhook,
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

/**
 * Customers without a card pay from their bank: a transfer to a one-time account number, or a USSD code dialled on
 * their phone. Nobody can charge those later, so the errand is paid before it goes out to agents, and given back if
 * no agent takes it; anything more it needs on the way (the item amount, a higher price, a tip) the customer pays
 * when asked, by card, transfer or USSD, and the change goes through once the money is in.
 */
describe('errands paid by bank transfer or USSD', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    t.payments.nextCharge = 'success';
  });
  afterAll(() => t.close());

  const trialBalance = () => t.app.get(WalletService).trialBalance();
  const errandRow = async (id: string) => (await t.db.select().from(errands).where(eq(errands.id, id)))[0]!;
  const paymentsFor = (errandId: string) =>
    t.db.select().from(payments).where(eq(payments.errandId, errandId)).orderBy(payments.createdAt);
  const refundsFor = async (errandId: string) =>
    (
      await t.db
        .select({ refund: refunds, reference: payments.reference })
        .from(refunds)
        .innerJoin(payments, eq(payments.id, refunds.paymentId))
        .where(eq(payments.errandId, errandId))
    ).map((r) => ({ ...r.refund, reference: r.reference }));
  /** Paid toward the errand and not in escrow or given back. */
  const paidFor = (errandId: string) =>
    t.app.get(LedgerService).balance(t.db, { type: 'errand_paid', ownerId: errandId }, 'NG');
  const heldFor = (errandId: string) => t.app.get(WalletService).heldFor(errandId, 'NG');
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
  const pay = (who: Person, errandId: string, body: Record<string, unknown> = {}) =>
    request(t.http).post(`/v1/errands/${errandId}/pay`).set(who.headers).send(body);
  const look = async (who: Person, errandId: string) =>
    (await request(t.http).get(`/v1/errands/${errandId}`).set(who.headers).expect(200)).body;
  /** A change to the errand, with how to pay for it if it needs money. */
  async function change(
    who: Person,
    errandId: string,
    event: string,
    options: { data?: Record<string, unknown>; pay?: Record<string, unknown>; status?: number } = {},
  ) {
    const res = await request(t.http)
      .post(`/v1/errands/${errandId}/events`)
      .set(who.headers)
      .send({ event, data: options.data ?? {}, ...(options.pay ? { pay: options.pay } : {}) });
    const status = options.status ?? 200;
    if (res.status !== status)
      throw new Error(`${event}: expected ${status}, got ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  }
  /** The customer's money reaches the provider, which tells the API. `amountKobo`: a different amount arrives. */
  const bankPays = (reference: string, amountKobo?: number) =>
    deliverWebhook(t, t.payments.pay(reference, amountKobo === undefined ? {} : { amountKobo })).expect(200);
  /** Registers a push token for the person, and returns the titles sent to it. */
  async function pushes(who: Person) {
    const token = `bank-errands-push-${who.userId}`;
    await request(t.http).put('/v1/devices/current/push-token').set(who.headers).send({ token }).expect(204);
    return () => t.push.sent.filter((p) => p.token === token).map((p) => p.title);
  }

  /** A customer, and an errand sent to be paid by transfer (or as `overrides` say). */
  async function sent(overrides: Record<string, unknown> = {}) {
    const customer = await signIn(t, 'customer');
    const errand = await createErrand(t, customer, { payWith: 'transfer', ...overrides });
    return { customer, errand };
  }
  /** ...paid, and out to agents. */
  async function paidUp(overrides: Record<string, unknown> = {}) {
    const ready = await sent(overrides);
    const asked = (await pay(ready.customer, ready.errand.id, { method: 'transfer' }).expect(200)).body;
    await bankPays(asked.payment.reference);
    return ready;
  }
  /** ...and taken by an agent. */
  async function underway(overrides: Record<string, unknown> = {}) {
    const ready = await paidUp(overrides);
    const agent = await signIn(t, 'agent');
    await act(t, agent, ready.errand.id, 'accept');
    return { ...ready, agent };
  }
  async function handOver(customer: Person, agent: Person, errandId: string) {
    await act(t, agent, errandId, 'mark_delivered');
    const { pin } = (await request(t.http).get(`/v1/errands/${errandId}/pin`).set(customer.headers).expect(200)).body;
    await act(t, agent, errandId, 'confirm_pin', { pin });
  }
  /** An agent's purchase errand waiting for its customer to lock the item amount. */
  async function itemSent(amountKobo: number) {
    const ready = await underway({ categoryKey: 'groceries' });
    await act(t, ready.agent, ready.errand.id, 'start');
    await act(t, ready.agent, ready.errand.id, 'send_item_amount', {
      amountKobo,
      photos: [await photo(t, ready.agent, ready.errand.id, 'receipt')],
    });
    return ready;
  }

  it('lets the development auto-pay pay a transfer or USSD code with no screen open, as for top-ups', async () => {
    const byTransfer = await sent();
    const transfer = (await pay(byTransfer.customer, byTransfer.errand.id, { method: 'transfer' }).expect(200)).body;
    const byUssd = await sent({ payWith: 'ussd' });
    const ussd = (await pay(byUssd.customer, byUssd.errand.id, { bank: '737' }).expect(200)).body;
    // What auto-pay does once its delay passes.
    t.payments.payByItself(transfer.payment.reference);
    t.payments.payByItself(ussd.payment.reference);
    await expect.poll(async () => (await errandRow(byTransfer.errand.id)).status).toBe('requested');
    await expect.poll(async () => (await errandRow(byUssd.errand.id)).status).toBe('requested');
    expect(await paidFor(byUssd.errand.id)).toBe(ussd.payment.amountKobo);
  });

  it('asks about raising the fee a while after the money is in, not after the errand was sent', async () => {
    const { customer, errand } = await sent();
    expect((await look(customer, errand.id)).raisePromptAt).toBeNull();
    const asked = (await pay(customer, errand.id, { method: 'transfer' }).expect(200)).body;
    await bankPays(asked.payment.reference);
    const view = await look(customer, errand.id);
    expect(view.status).toBe('requested');
    const [paid] = await t.db
      .select()
      .from(errandEvents)
      .where(and(eq(errandEvents.errandId, errand.id), eq(errandEvents.event, 'payment_received')));
    const prompt = t.timers.pending.find(
      (p) => p.job.event === 'raise_prompt' && p.job.errandId === errand.id && p.job.version === view.version,
    );
    expect(Date.parse(view.raisePromptAt) - paid!.createdAt.getTime()).toBe(prompt!.delayMs);
  });

  it('goes out to agents only once the transfer is in, and pays the agent from it', async () => {
    const { customer, errand } = await sent();
    expect(errand.status).toBe('awaiting_payment');
    expect(await errandRow(errand.id)).toMatchObject({ payWith: 'transfer', cardId: null });
    // Not on the board until it is paid: no agent can take it.
    expect((await act(t, await signIn(t, 'agent'), errand.id, 'accept', {}, 404)).error.code).toBe('errand_not_found');

    const issue = vi.spyOn(t.payments, 'createTransferDeposit');
    const asked = (await pay(customer, errand.id, { method: 'transfer' }).expect(200)).body;
    expect(asked).toMatchObject({
      status: 'awaiting_payment',
      payWith: 'transfer',
      payment: {
        method: 'transfer',
        purpose: 'errand',
        amountKobo: HELD,
        for: null,
        transfer: { accountNumber: '9900000001', accountName: 'Jiffo Checkout', bankName: 'Test Bank' },
        ussd: null,
      },
    });
    expect(new Date(asked.payment.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(issue).toHaveBeenCalledWith(
      expect.objectContaining({
        reference: asked.payment.reference,
        amountKobo: HELD,
        email: `${customer.userId}@customers.jiffoapp.com`,
      }),
    );
    // Asked again, the same account: someone who has sent money already is never given another to send it to.
    expect((await pay(customer, errand.id, { method: 'transfer' }).expect(200)).body.payment.reference).toBe(
      asked.payment.reference,
    );
    expect((await look(customer, errand.id)).payment.reference).toBe(asked.payment.reference);
    expect(issue).toHaveBeenCalledTimes(1);

    await bankPays(asked.payment.reference);
    expect((await errandRow(errand.id)).status).toBe('requested');
    const [paid] = await paymentsFor(errand.id);
    expect(paid).toMatchObject({ purpose: 'errand', method: 'transfer', status: 'succeeded', paidKobo: HELD });
    expect(await journal(`payment:${paid!.id}`)).toEqual({
      provider_cash: HELD - feeOf(HELD),
      provider_fees: feeOf(HELD),
      errand_paid: -HELD,
    });
    expect(await look(customer, errand.id)).toMatchObject({ status: 'requested', payment: null });

    // Taken from what was paid: nothing to charge.
    const agent = await signIn(t, 'agent');
    await act(t, agent, errand.id, 'accept');
    expect(await heldFor(errand.id)).toEqual({ feeKobo: HELD, itemsKobo: 0 });
    expect(await paidFor(errand.id)).toBe(0);
    expect((await look(agent, errand.id)).payment).toBeNull();
    await act(t, agent, errand.id, 'start');
    await handOver(customer, agent, errand.id);
    expect((await errandRow(errand.id)).status).toBe('completed');
    expect(await refundsFor(errand.id)).toEqual([]);
    expect(await trialBalance()).toBe(0);
  });

  it('pays by USSD from the bank the customer picks', async () => {
    const { customer, errand } = await sent({ payWith: 'ussd' });
    expect(await errandRow(errand.id)).toMatchObject({ status: 'awaiting_payment', payWith: 'ussd' });
    const listed = await request(t.http).get('/v1/payment-methods/ussd-banks').set(customer.headers).expect(200);
    expect(listed.body.banks).toEqual(
      expect.arrayContaining([
        { code: '737', name: 'GTBank' },
        { code: '966', name: 'Zenith Bank' },
      ]),
    );

    expect((await pay(customer, errand.id, { method: 'ussd' }).expect(400)).body.error.code).toBe('invalid_request');
    expect((await pay(customer, errand.id, {}).expect(422)).body.error.code).toBe('ussd_bank_needed');
    expect((await pay(customer, errand.id, { method: 'ussd', bank: '000' }).expect(422)).body.error.code).toBe(
      'ussd_bank_not_supported',
    );
    // Paid the way it was sent, the bank alone is enough.
    const zenith = (await pay(customer, errand.id, { bank: '966' }).expect(200)).body.payment;
    expect(zenith).toMatchObject({
      method: 'ussd',
      amountKobo: HELD,
      transfer: null,
      ussd: { code: expect.stringMatching(/^\*966\*.+#$/), bankName: 'Zenith Bank' },
    });
    // Another bank is another code; the same bank again, the same one.
    const gtbank = (await pay(customer, errand.id, { method: 'ussd', bank: '737' }).expect(200)).body.payment;
    expect(gtbank.ussd).toMatchObject({ code: expect.stringMatching(/^\*737\*.+#$/), bankName: 'GTBank' });
    expect(gtbank.reference).not.toBe(zenith.reference);
    expect((await pay(customer, errand.id, { method: 'ussd', bank: '737' }).expect(200)).body.payment.reference).toBe(
      gtbank.reference,
    );

    await bankPays(gtbank.reference);
    expect((await errandRow(errand.id)).status).toBe('requested');
    expect((await paymentsFor(errand.id)).map((p) => [p.method, p.status])).toEqual([
      ['ussd', 'pending'],
      ['ussd', 'succeeded'],
    ]);
    // The other code, dialled after all: kept with the errand, and given back once it ends.
    await bankPays(zenith.reference);
    expect(await paidFor(errand.id)).toBe(2 * HELD);
    await change(customer, errand.id, 'cancel', { data: { reason: 'Paid twice' } });
    expect((await refundsFor(errand.id)).map((r) => r.amountKobo)).toEqual([HELD, HELD]);
    expect(await trialBalance()).toBe(0);
  });

  it('can be paid with a saved card instead', async () => {
    const { customer, errand } = await sent();
    const card = await savedCard(t, customer);
    // An account was given first; the customer then pays by card after all.
    const asked = (await pay(customer, errand.id, { method: 'transfer' }).expect(200)).body.payment;
    expect((await pay(customer, errand.id, { cardId: card.id, bank: '737' }).expect(400)).body.error.code).toBe(
      'invalid_request',
    );
    const charge = vi.spyOn(t.payments, 'chargeCard');
    // A card named is a card payment, whatever the errand was sent with.
    const paid = (await pay(customer, errand.id, { cardId: card.id }).expect(200)).body;
    expect(paid).toMatchObject({ status: 'requested', payWith: 'transfer', payment: null });
    expect(charge).toHaveBeenCalledWith(expect.objectContaining({ amountKobo: HELD }));
    expect(await paidFor(errand.id)).toBe(HELD);
    // The account it no longer needs isn't shown as something to pay.
    expect((await look(customer, errand.id)).payment).toBeNull();
    // Sent to it all the same, the money is kept with the errand, and given back at the end.
    await bankPays(asked.reference);
    expect(await paidFor(errand.id)).toBe(2 * HELD);
    await change(customer, errand.id, 'cancel', { data: { reason: 'Paid twice' } });
    expect((await refundsFor(errand.id)).map((r) => r.amountKobo)).toEqual([HELD, HELD]);
    expect(await trialBalance()).toBe(0);
  });

  it('gives the money back when no agent takes the errand, or its customer cancels', async () => {
    const urgent = await paidUp({ urgent: true });
    await t.timers.fireWhere((job) => job.errandId === urgent.errand.id && job.event === 'expire');
    expect((await errandRow(urgent.errand.id)).status).toBe('expired');
    const [paid] = await paymentsFor(urgent.errand.id);
    expect(await refundsFor(urgent.errand.id)).toEqual([
      expect.objectContaining({ paymentId: paid!.id, amountKobo: HELD, reason: 'errand', status: 'requested' }),
    ]);
    expect(await paidFor(urgent.errand.id)).toBe(0);
    await t.jobs.run('payments.retry');
    expect([...t.payments.refunds.values()].filter((r) => r.reference === paid!.reference)).toEqual([
      expect.objectContaining({ amountKobo: HELD }),
    ]);

    const board = await paidUp();
    await change(board.customer, board.errand.id, 'cancel', { data: { reason: 'Not needed any more' } });
    expect(await refundsFor(board.errand.id)).toEqual([expect.objectContaining({ amountKobo: HELD })]);
    expect(await trialBalance()).toBe(0);
  });

  it('closes an errand whose money never came, and gives back a transfer that lands after', async () => {
    const { customer, errand } = await sent();
    const asked = (await pay(customer, errand.id, { method: 'transfer' }).expect(200)).body;
    await t.timers.fireWhere((job) => job.errandId === errand.id && job.event === 'payment_timeout');
    expect((await errandRow(errand.id)).status).toBe('expired');
    expect((await look(customer, errand.id)).payment).toBeNull();
    expect((await pay(customer, errand.id, { method: 'transfer' }).expect(409)).body.error.code).toBe(
      'not_awaiting_payment',
    );

    await bankPays(asked.payment.reference);
    expect((await paymentsFor(errand.id))[0]).toMatchObject({ status: 'succeeded' });
    expect(await refundsFor(errand.id)).toEqual([expect.objectContaining({ amountKobo: HELD })]);
    expect(await paidFor(errand.id)).toBe(0);
    expect(await trialBalance()).toBe(0);
  });

  it('waits for the rest when less arrives than was asked', async () => {
    const { customer, errand } = await sent();
    const asked = (await pay(customer, errand.id, { method: 'transfer' }).expect(200)).body;
    const told = vi.spyOn(t.app.get(RealtimeGateway), 'toUser');
    await bankPays(asked.payment.reference, 200_000);
    expect((await errandRow(errand.id)).status).toBe('awaiting_payment');
    expect(await paidFor(errand.id)).toBe(200_000);
    // The errand is as it was, but the customer's screen looks again: what it waits for is less now.
    expect(told).toHaveBeenCalledWith(customer.userId, 'customer', 'errand.payment', { errandId: errand.id });

    const rest = (await pay(customer, errand.id, { method: 'transfer' }).expect(200)).body.payment;
    expect(rest).toMatchObject({ amountKobo: HELD - 200_000 });
    expect(rest.reference).not.toBe(asked.payment.reference);
    await bankPays(rest.reference);
    expect((await errandRow(errand.id)).status).toBe('requested');
    expect(await paidFor(errand.id)).toBe(HELD);
    expect(await trialBalance()).toBe(0);
  });

  it('locks the item amount as soon as the transfer for it is in', async () => {
    const { customer, errand, agent } = await itemSent(500_000);
    // Nothing was paid toward items, and there is no card to charge: the customer is asked how to pay.
    const needed = await change(customer, errand.id, 'lock_item_amount', { status: 409 });
    expect(needed.error).toMatchObject({ code: 'payment_needed', shortKobo: 500_000 });

    const waiting = await change(customer, errand.id, 'lock_item_amount', { pay: { method: 'transfer' }, status: 409 });
    expect(waiting.error).toMatchObject({
      code: 'payment_pending',
      payment: { method: 'transfer', purpose: 'errand', amountKobo: 500_000, for: 'lock_item_amount' },
    });
    expect((await errandRow(errand.id)).status).toBe('item_pending');
    expect((await look(customer, errand.id)).payment.reference).toBe(waiting.error.payment.reference);
    expect((await look(agent, errand.id)).payment).toBeNull();

    // Locked when the money comes, without the customer having to come back to the app.
    await bankPays(waiting.error.payment.reference);
    expect((await errandRow(errand.id)).status).toBe('items_locked');
    expect(await heldFor(errand.id)).toEqual({ feeKobo: HELD, itemsKobo: 500_000 });

    const before = (await balanceOf(t, agent)).availableKobo;
    await handOver(customer, agent, errand.id);
    expect((await balanceOf(t, agent)).availableKobo - before).toBeGreaterThanOrEqual(500_000);
    expect(await refundsFor(errand.id)).toEqual([]);
    expect(await trialBalance()).toBe(0);
  });

  it('takes a higher price with a saved card, and gives each payment back its share', async () => {
    const { customer, errand, agent } = await underway();
    const card = await savedCard(t, customer);
    await act(t, agent, errand.id, 'send_offer', { amountKobo: 300_000 });
    const charge = vi.spyOn(t.payments, 'chargeCard');
    await change(customer, errand.id, 'accept_offer', { pay: { method: 'card', cardId: card.id } });
    expect(charge).toHaveBeenCalledWith(expect.objectContaining({ amountKobo: 330_000 - HELD }));
    expect(await heldFor(errand.id)).toEqual({ feeKobo: 330_000, itemsKobo: 0 });
    // Still an errand paid by transfer: the card isn't charged again unasked.
    expect(await errandRow(errand.id)).toMatchObject({ payWith: 'transfer', cardId: null });

    await change(customer, errand.id, 'cancel', { data: { reason: 'Too dear now' } });
    const [transfer, byCard] = await paymentsFor(errand.id);
    expect(byCard).toMatchObject({ method: 'card', cardId: card.id });
    expect(
      (await refundsFor(errand.id)).map((r) => [r.paymentId, r.amountKobo]).sort((a, b) => Number(a[1]) - Number(b[1])),
    ).toEqual([
      [byCard!.id, 330_000 - HELD],
      [transfer!.id, HELD],
    ]);
    expect(await trialBalance()).toBe(0);
  });

  it('raises the fee once the difference is in', async () => {
    const { customer, errand } = await paidUp();
    const needed = await change(customer, errand.id, 'raise_fee', { data: { amountKobo: 300_000 }, status: 409 });
    expect(needed.error).toMatchObject({ code: 'payment_needed', shortKobo: 330_000 - HELD });
    expect((await errandRow(errand.id)).feeKobo).toBe(FEE);

    const waiting = await change(customer, errand.id, 'raise_fee', {
      data: { amountKobo: 300_000 },
      pay: { method: 'ussd', bank: '737' },
      status: 409,
    });
    expect(waiting.error.payment).toMatchObject({ method: 'ussd', amountKobo: 330_000 - HELD, for: 'raise_fee' });
    expect((await errandRow(errand.id)).feeKobo).toBe(FEE);
    await bankPays(waiting.error.payment.reference);
    expect(await errandRow(errand.id)).toMatchObject({ status: 'requested', feeKobo: 300_000 });

    const agent = await signIn(t, 'agent');
    await act(t, agent, errand.id, 'accept');
    expect(await heldFor(errand.id)).toEqual({ feeKobo: 330_000, itemsKobo: 0 });
    expect(await paidFor(errand.id)).toBe(0);
    expect(await trialBalance()).toBe(0);
  });

  it('keeps money for a change that no longer stands, and gives it back at the end', async () => {
    const { customer, errand } = await paidUp();
    const waiting = await change(customer, errand.id, 'raise_fee', {
      data: { amountKobo: 300_000 },
      pay: { method: 'transfer' },
      status: 409,
    });
    expect((await look(customer, errand.id)).payment).toMatchObject({ for: 'raise_fee' });
    // An agent takes it at the old fee before the money comes: there is nothing to pay it for now.
    const agent = await signIn(t, 'agent');
    await act(t, agent, errand.id, 'accept');
    expect((await look(customer, errand.id)).payment).toBeNull();
    await bankPays(waiting.error.payment.reference);
    expect(await errandRow(errand.id)).toMatchObject({ status: 'accepted', feeKobo: FEE });
    expect(await paidFor(errand.id)).toBe(330_000 - HELD);

    await act(t, agent, errand.id, 'start');
    await handOver(customer, agent, errand.id);
    const late = (await paymentsFor(errand.id))[1]!;
    expect(await refundsFor(errand.id)).toEqual([
      expect.objectContaining({ paymentId: late.id, amountKobo: 330_000 - HELD }),
    ]);
    expect(await trialBalance()).toBe(0);
  });

  it('takes a tip by transfer or card, and tells the agent once it is in', async () => {
    const { customer, errand, agent } = await underway();
    await act(t, agent, errand.id, 'start');
    await handOver(customer, agent, errand.id);
    const told = await pushes(agent);
    const tip = (body: Record<string, unknown>) =>
      request(t.http).post(`/v1/errands/${errand.id}/tip`).set(customer.headers).send(body);

    expect((await tip({ amountKobo: 50_000 }).expect(409)).body.error).toMatchObject({
      code: 'payment_needed',
      shortKobo: 50_000,
    });
    const waiting = (await tip({ amountKobo: 50_000, pay: { method: 'transfer' } }).expect(409)).body.error;
    expect(waiting).toMatchObject({
      code: 'payment_pending',
      payment: { method: 'transfer', purpose: 'tip', amountKobo: 50_000, for: null },
    });
    expect(told()).not.toContain('You got a tip');

    const before = await balanceOf(t, agent);
    await bankPays(waiting.payment.reference);
    const after = await balanceOf(t, agent);
    expect(after.availableKobo + after.heldKobo - before.availableKobo - before.heldKobo).toBe(50_000);
    expect(told().filter((title) => title === 'You got a tip')).toHaveLength(1);
    expect((await tip({ amountKobo: 50_000, pay: { method: 'transfer' } }).expect(409)).body.error.code).toBe(
      'already_tipped',
    );
    expect(await refundsFor(errand.id)).toEqual([]);

    // On another errand, a tip by card: charged at once, and the agent told once.
    const other = await underway();
    await act(t, other.agent, other.errand.id, 'start');
    await handOver(other.customer, other.agent, other.errand.id);
    const toldOther = await pushes(other.agent);
    const card = await savedCard(t, other.customer);
    const tipOther = (body: Record<string, unknown>) =>
      request(t.http).post(`/v1/errands/${other.errand.id}/tip`).set(other.customer.headers).send(body);
    // A transfer asked for first, then the customer tips by card instead.
    const byTransfer = (await tipOther({ amountKobo: 40_000, pay: { method: 'transfer' } }).expect(409)).body.error;
    expect((await look(other.customer, other.errand.id)).payment).toMatchObject({ purpose: 'tip' });
    await tipOther({ amountKobo: 30_000, pay: { method: 'card', cardId: card.id } }).expect(201);
    expect(toldOther().filter((title) => title === 'You got a tip')).toHaveLength(1);
    expect((await look(other.customer, other.errand.id)).payment).toBeNull();
    // Sent all the same, it is given back: the agent was tipped once.
    await bankPays(byTransfer.payment.reference);
    expect(await refundsFor(other.errand.id)).toEqual([expect.objectContaining({ amountKobo: 40_000 })]);
    expect(await trialBalance()).toBe(0);
  });

  it('lets support share out only what the customer paid, with no card to charge', async () => {
    const { errand } = await itemSent(900_000);
    await t.timers.fireWhere((job) => job.errandId === errand.id && job.event === 'item_lock_timeout');
    expect((await errandRow(errand.id)).status).toBe('disputed');

    const ops = await adminAs(t, 'operations');
    const shown = (await request(t.http).get(`/v1/admin/errands/${errand.id}`).set(ops.headers).expect(200)).body;
    expect(shown.errand.payWith).toBe('transfer');
    expect(shown.money).toMatchObject({ card: null, paidKobo: 0, heldFeeKobo: HELD });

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
    const charge = vi.spyOn(t.payments, 'chargeCard');
    const refused = await settle(900_000);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('customer_funds_low');
    expect(charge).not.toHaveBeenCalled();
    expect((await errandRow(errand.id)).status).toBe('disputed');

    expect((await settle(0)).status).toBe(200);
    expect((await errandRow(errand.id)).status).toBe('completed');
    // What the agent and Jiffo didn't take goes back to the transfer.
    expect(await refundsFor(errand.id)).toEqual([expect.objectContaining({ amountKobo: HELD - 250_000 })]);
    expect(await trialBalance()).toBe(0);
  });

  it("is the customer's own errand to pay", async () => {
    const { errand } = await sent();
    const someoneElse = await signIn(t, 'customer');
    expect((await pay(someoneElse, errand.id, { method: 'transfer' }).expect(404)).body.error.code).toBe(
      'errand_not_found',
    );
    const agent = await signIn(t, 'agent');
    expect((await pay(agent, errand.id, { method: 'transfer' }).expect(403)).body.error.code).toBe('wrong_app');
    expect(await paymentsFor(errand.id)).toEqual([]);
  });
});
