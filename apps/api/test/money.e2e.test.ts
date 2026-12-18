import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { earningHolds, ledgerAccounts, payouts } from '../src/db/schema';
import { LedgerService } from '../src/money/ledger.service';
import {
  act,
  balanceOf,
  createErrand,
  createTestApp,
  errandBody,
  moneyProbes,
  photo,
  deliverWebhook,
  savedCard,
  signIn,
  type Person,
  type TestApp,
  clearReconciliationPauses,
  signed,
} from './helpers';

/** Fee 250,000 kobo; service fee 10% = 25,000; Bronze commission 15% = 37,500. */
const FEE = 250_000;
const SERVICE = 25_000;
const COMMISSION = 37_500;

describe('money', () => {
  let t: TestApp;
  let agent: Person;

  beforeAll(async () => {
    t = await createTestApp();
    agent = await signIn(t, 'agent');
  });
  afterAll(() => t.close());

  const { trialBalance, paymentsFor, refundsFor, paidFor, heldFor } = moneyProbes(() => t);
  const revenue = () => t.app.get(LedgerService).balance(t.db, { type: 'platform_revenue' }, 'NG');
  const runToDelivered = async (id: string) => {
    await act(t, agent, id, 'accept');
    await act(t, agent, id, 'start');
  };
  const pin = async (person: Person, id: string) =>
    (await request(t.http).get(`/v1/errands/${id}/pin`).set(person.headers).expect(200)).body.pin as string;

  describe('paying for errands', () => {
    it('sends errands paid by card or from the bank only, never from a wallet', async () => {
      const buyer = await signIn(t, 'customer');
      await savedCard(t, buyer);
      const { payWith: _, ...unsaid } = errandBody();
      for (const body of [unsaid, errandBody({ payWith: 'wallet' })]) {
        const res = await request(t.http).post('/v1/errands').set(buyer.headers).send(body).expect(400);
        expect(res.body.error).toMatchObject({ code: 'invalid_request', issues: [{ path: 'payWith' }] });
      }
      // Customers have no wallet to add money to.
      await request(t.http).post('/v1/wallet/deposits').set(buyer.headers).send({ amountKobo: 500_000 }).expect(404);
      await request(t.http).get('/v1/wallet/deposits').set(buyer.headers).expect(404);
    });

    it('charges the card on accept, pays the agent at hand-off and keeps the platform share', async () => {
      const buyer = await signIn(t, 'customer');
      const card = await savedCard(t, buyer);
      const errand = await createErrand(t, buyer);
      expect(errand).toMatchObject({ feeKobo: FEE, serviceFeeKobo: SERVICE, payWith: 'card' });
      expect(await paymentsFor(errand.id)).toEqual([]); // nothing taken before accept

      const before = await revenue();
      await runToDelivered(errand.id);
      expect(await paymentsFor(errand.id)).toMatchObject([
        { purpose: 'errand', method: 'card', cardId: card.id, amountKobo: FEE + SERVICE, status: 'succeeded' },
      ]);
      const view = await request(t.http).get(`/v1/errands/${errand.id}`).set(buyer.headers).expect(200);
      expect(view.body.held).toEqual({ feeKobo: FEE + SERVICE, itemsKobo: 0 });
      await act(t, agent, errand.id, 'mark_delivered');
      await act(t, agent, errand.id, 'confirm_pin', { pin: await pin(buyer, errand.id) });

      expect((await revenue()) - before).toBe(SERVICE + COMMISSION);
      // The agent's job shows how it paid them, and their list and week show what they earned.
      const job = (await request(t.http).get(`/v1/errands/${errand.id}`).set(agent.headers).expect(200)).body;
      expect(job.settlement).toMatchObject({
        agentKobo: FEE - COMMISSION,
        commissionKobo: COMMISSION,
        itemsKobo: 0,
        tipKobo: 0,
        tier: 'bronze',
      });
      expect(job.settlement.heldUntil).toBeTruthy();
      const jobs = (await request(t.http).get('/v1/errands').set(agent.headers).expect(200)).body;
      expect(jobs.find((e: { id: string }) => e.id === errand.id).earnedKobo).toBe(FEE - COMMISSION);
      const wallet = await balanceOf(t, agent);
      expect(wallet.week).toHaveLength(7);
      expect(wallet.week.at(-1).earnedKobo).toBeGreaterThanOrEqual(FEE - COMMISSION);
      expect(wallet.tier).toBe('bronze');
      expect(wallet.heldKobo).toBeGreaterThanOrEqual(FEE - COMMISSION);
      expect(wallet.upcoming.at(-1)).toMatchObject({ amountKobo: FEE - COMMISSION });
      // All of what the card paid went to the agent and Jiffo: nothing is left with the errand.
      expect(await paidFor(errand.id)).toBe(0);
      expect(await trialBalance()).toBe(0);
    });

    it('lets the customer raise the fee while matching, and charges the raised fee on accept', async () => {
      const buyer = await signIn(t, 'customer');
      await savedCard(t, buyer);
      const errand = await createErrand(t, buyer);
      expect(errand.allowedEvents).toEqual(['cancel', 'raise_fee']);

      const raised = await act(t, buyer, errand.id, 'raise_fee', { amountKobo: FEE + 20_000 });
      expect(raised).toMatchObject({ status: 'requested', feeKobo: FEE + 20_000, serviceFeeKobo: SERVICE + 2_000 });
      expect(await paymentsFor(errand.id)).toEqual([]); // still nothing taken

      const lower = await act(t, buyer, errand.id, 'raise_fee', { amountKobo: FEE }, 422);
      expect(lower.error.code).toBe('fee_not_raised');
      await act(t, agent, errand.id, 'raise_fee', { amountKobo: FEE + 30_000 }, 404);
      // A stranger gets "not found" even with a malformed request; a stale screen is told to refresh.
      await act(t, await signIn(t, 'customer'), errand.id, 'raise_fee', {}, 404);
      const stale = await request(t.http)
        .post(`/v1/errands/${errand.id}/events`)
        .set(buyer.headers)
        .send({ event: 'raise_fee', version: 0, data: { amountKobo: FEE + 40_000 } })
        .expect(409);
      expect(stale.body.error.code).toBe('errand_changed');

      // The agent who accepts gets the raised fee, and that is what the card pays.
      const accepted = await act(t, agent, errand.id, 'accept');
      expect(accepted.allowedEvents).not.toContain('raise_fee');
      expect((await paymentsFor(errand.id)).map((p) => p.amountKobo)).toEqual([FEE + 20_000 + SERVICE + 2_000]);
      expect(await heldFor(errand.id)).toEqual({ feeKobo: FEE + 20_000 + SERVICE + 2_000, itemsKobo: 0 });
      await act(t, buyer, errand.id, 'raise_fee', { amountKobo: FEE + 21_000 }, 409);
      expect(await trialBalance()).toBe(0);
    });

    it('charges the card for item money, kept apart and paid to the agent untouched', async () => {
      const buyer = await signIn(t, 'customer');
      await savedCard(t, buyer);
      const errand = await createErrand(t, buyer, { categoryKey: 'groceries' });
      await runToDelivered(errand.id);
      await act(t, agent, errand.id, 'send_item_amount', {
        amountKobo: 3_000_000,
        photos: [await photo(t, agent, errand.id, 'receipt')],
      });
      const locked = await act(t, buyer, errand.id, 'lock_item_amount');
      expect(locked.held).toEqual({ feeKobo: FEE + SERVICE, itemsKobo: 3_000_000 });
      expect(locked.itemsLocked).toBe(true);
      expect((await paymentsFor(errand.id)).map((p) => p.amountKobo)).toEqual([FEE + SERVICE, 3_000_000]);

      const agentBefore = (await balanceOf(t, agent)).availableKobo;
      const revenueBefore = await revenue();
      await act(t, agent, errand.id, 'mark_delivered');
      await act(t, agent, errand.id, 'send_dropoff_photo', {
        photo: await photo(t, agent, errand.id, 'dropoff_photo'),
      });
      await act(t, buyer, errand.id, 'approve_photo');
      // Item money is withdrawable at once and carries no commission.
      expect((await balanceOf(t, agent)).availableKobo - agentBefore).toBe(3_000_000);
      expect((await revenue()) - revenueBefore).toBe(SERVICE + COMMISSION);
      expect(await trialBalance()).toBe(0);
    });

    it('keeps both escrows frozen while a dispute is open', async () => {
      const buyer = await signIn(t, 'customer');
      await savedCard(t, buyer);
      const errand = await createErrand(t, buyer, { categoryKey: 'groceries' });
      await runToDelivered(errand.id);
      await act(t, agent, errand.id, 'send_item_amount', {
        amountKobo: 500_000,
        photos: [await photo(t, agent, errand.id, 'receipt')],
      });
      await act(t, buyer, errand.id, 'lock_item_amount');
      await act(t, buyer, errand.id, 'open_dispute', { reason: 'Wrong items' });
      // A dispute freezes the money where it is until admin decides: nothing goes back to the card yet.
      const escrows = await t.db.select().from(ledgerAccounts).where(eq(ledgerAccounts.ownerId, errand.id));
      expect(Object.fromEntries(escrows.map((a) => [a.type, a.balance]))).toEqual({
        errand_paid: 0,
        fee_escrow: FEE + SERVICE,
        item_escrow: 500_000,
      });
      expect(await refundsFor(errand.id)).toEqual([]);
    });

    it('takes a tip once, all of it to the agent', async () => {
      const buyer = await signIn(t, 'customer');
      await savedCard(t, buyer);
      const errand = await createErrand(t, buyer);
      await request(t.http)
        .post(`/v1/errands/${errand.id}/tip`)
        .set(buyer.headers)
        .send({ amountKobo: 50_000 })
        .expect(409);
      await runToDelivered(errand.id);
      await act(t, agent, errand.id, 'mark_delivered');
      await act(t, agent, errand.id, 'confirm_pin', { pin: await pin(buyer, errand.id) });

      const heldBefore = (await balanceOf(t, agent)).heldKobo;
      await request(t.http)
        .post(`/v1/errands/${errand.id}/tip`)
        .set(buyer.headers)
        .send({ amountKobo: 50_000 })
        .expect(201);
      expect((await balanceOf(t, agent)).heldKobo - heldBefore).toBe(50_000);
      const again = await request(t.http)
        .post(`/v1/errands/${errand.id}/tip`)
        .set(buyer.headers)
        .send({ amountKobo: 50_000 })
        .expect(409);
      expect(again.body.error.code).toBe('already_tipped');
      expect((await paymentsFor(errand.id)).map((p) => [p.purpose, p.amountKobo])).toEqual([
        ['errand', FEE + SERVICE],
        ['tip', 50_000],
      ]);
    });
  });

  describe('agent earnings and withdrawals', () => {
    let earner: Person;

    beforeAll(async () => {
      earner = await signIn(t, 'agent', { firstName: 'Túndé' });
      await request(t.http).patch('/v1/me').set(earner.headers).send({ lastName: 'Bakare' }).expect(200);
      const buyer = await signIn(t, 'customer');
      await savedCard(t, buyer);
      for (let i = 0; i < 2; i++) {
        const errand = await createErrand(t, buyer);
        await act(t, earner, errand.id, 'accept');
        await act(t, earner, errand.id, 'start');
        await act(t, earner, errand.id, 'mark_delivered');
        await act(t, earner, errand.id, 'confirm_pin', { pin: await pin(buyer, errand.id) });
      }
    });

    it('holds Bronze earnings for 24 hours, then makes them available', async () => {
      let wallet = await balanceOf(t, earner);
      expect(wallet).toMatchObject({ availableKobo: 0, heldKobo: 2 * (FEE - COMMISSION) });
      const due = new Date(Date.now() - 1000);
      await t.db.update(earningHolds).set({ availableAt: due }).where(eq(earningHolds.userId, earner.userId));
      wallet = await balanceOf(t, earner);
      expect(wallet).toMatchObject({ availableKobo: 2 * (FEE - COMMISSION), heldKobo: 0, upcoming: [] });
      // Reading the wallet changes nothing; the recurring job moves the money in the ledger.
      const holds = () => t.db.select().from(earningHolds).where(eq(earningHolds.userId, earner.userId));
      expect((await holds()).every((h) => h.releasedAt === null)).toBe(true);
      await t.jobs.run('payouts.retry');
      expect((await holds()).every((h) => h.releasedAt !== null)).toBe(true);
      expect(await balanceOf(t, earner)).toMatchObject({ availableKobo: 2 * (FEE - COMMISSION), heldKobo: 0 });
      expect(await trialBalance()).toBe(0);
    });

    it('accepts only a payout account in the agent’s own name', async () => {
      t.payments.accounts.set('058:0123456789', 'BAKARE TUNDE ADEWALE');
      t.payments.accounts.set('058:0987654321', 'CHIOMA OKAFOR');
      await signed(t, earner)
        .post('/v1/wallet/withdrawals')
        .send({ requestId: randomUUID(), amountKobo: 100_000, speed: 'instant' })
        .expect(409);

      const wrong = await signed(t, earner)
        .put('/v1/payout-account')
        .send({ bankCode: '058', accountNumber: '0987654321' })
        .expect(422);
      expect(wrong.body.error).toMatchObject({ code: 'account_name_mismatch', accountName: 'CHIOMA OKAFOR' });
      const missing = await signed(t, earner)
        .put('/v1/payout-account')
        .send({ bankCode: '058', accountNumber: '1111111111' })
        .expect(422);
      expect(missing.body.error.code).toBe('account_not_found');
      const ok = await signed(t, earner)
        .put('/v1/payout-account')
        .send({ bankCode: '058', accountNumber: '0123456789' })
        .expect(200);
      expect(ok.body).toEqual({
        bankCode: '058',
        bankName: 'Guaranty Trust Bank',
        accountNumber: '******6789',
        accountName: 'BAKARE TUNDE ADEWALE',
        inReview: false,
        pending: null,
      });

      const nameless = await signIn(t, 'agent');
      const res = await signed(t, nameless)
        .put('/v1/payout-account')
        .send({ bankCode: '058', accountNumber: '0123456789' })
        .expect(409);
      expect(res.body.error.code).toBe('profile_incomplete');
    });

    it('sends an instant withdrawal for a fee, and settles it when the bank confirms', async () => {
      const start = (await balanceOf(t, earner)).availableKobo;
      const res = await signed(t, earner)
        .post('/v1/wallet/withdrawals')
        .send({ requestId: randomUUID(), amountKobo: 100_000, speed: 'instant' })
        .expect(201);
      expect(res.body).toMatchObject({ status: 'processing', amountKobo: 100_000, feeKobo: 10_000, sendKobo: 90_000 });
      expect((await balanceOf(t, earner)).availableKobo).toBe(start - 100_000);

      const [row] = await t.db.select().from(payouts).where(eq(payouts.id, res.body.id));
      expect(t.payments.transfers.get(row!.reference)).toMatchObject({
        amountKobo: 90_000,
        recipientCode: 'RCP_058_0123456789',
      });
      const fees = () => t.app.get(LedgerService).balance(t.db, { type: 'provider_fees' }, 'NG');
      const feesBefore = await fees();
      await deliverWebhook(t, t.payments.settleTransfer(row!.reference, 'success')).expect(200);
      const [done] = await t.db.select().from(payouts).where(eq(payouts.id, res.body.id));
      expect(done!.status).toBe('succeeded');
      // Paystack's own transfer fee is booked, so reconciliation stays exact.
      expect((await fees()) - feesBefore).toBe(t.payments.transferFeeKobo);
      expect(await trialBalance()).toBe(0);
    });

    it('recovers a transfer whose answer was lost, without paying twice', async () => {
      const start = (await balanceOf(t, earner)).availableKobo;
      const transfer = t.payments.transfer.bind(t.payments);
      t.payments.transfer = async (input) => {
        await transfer(input); // the bank takes it...
        throw new Error('socket hang up'); // ...but the answer never arrives
      };
      try {
        const res = await signed(t, earner)
          .post('/v1/wallet/withdrawals')
          .send({ requestId: randomUUID(), amountKobo: 30_000, speed: 'instant' })
          .expect(201);
        expect(res.body.status).toBe('processing');
      } finally {
        t.payments.transfer = transfer;
      }
      expect((await balanceOf(t, earner)).availableKobo).toBe(start - 30_000);
      expect([...t.payments.transfers.values()].filter((x) => x.amountKobo === 20_000)).toHaveLength(1);
    });

    it('gives the money back when the provider refuses a transfer outright', async () => {
      const start = (await balanceOf(t, earner)).availableKobo;
      t.payments.rejectNextTransfer = 'Transfer recipient is no longer valid';
      const res = await signed(t, earner)
        .post('/v1/wallet/withdrawals')
        .send({ requestId: randomUUID(), amountKobo: 25_000, speed: 'instant' })
        .expect(201);
      // The agent gets a general reason; the provider's words stay with support.
      expect(res.body).toMatchObject({
        status: 'failed',
        failureReason: expect.stringContaining('bank account details'),
      });
      expect((await balanceOf(t, earner)).availableKobo).toBe(start);
    });

    it('retries an instant withdrawal within minutes when the provider was unreachable', async () => {
      const transfer = t.payments.transfer.bind(t.payments);
      t.payments.transfer = async () => {
        throw new Error('ETIMEDOUT');
      };
      let id = '';
      try {
        const res = await signed(t, earner)
          .post('/v1/wallet/withdrawals')
          .send({ requestId: randomUUID(), amountKobo: 20_000, speed: 'instant' })
          .expect(201);
        expect(res.body.status).toBe('requested');
        id = res.body.id;
      } finally {
        t.payments.transfer = transfer;
      }
      await t.db
        .update(payouts)
        .set({ createdAt: new Date(Date.now() - 2 * 60_000) })
        .where(eq(payouts.id, id));
      await t.jobs.run('payouts.retry');
      const [row] = await t.db.select().from(payouts).where(eq(payouts.id, id));
      expect(row!.status).toBe('processing');
    });

    it('gives the full amount back, fee included, when the bank bounces it', async () => {
      const start = (await balanceOf(t, earner)).availableKobo;
      const res = await signed(t, earner)
        .post('/v1/wallet/withdrawals')
        .send({ requestId: randomUUID(), amountKobo: 50_000, speed: 'instant' })
        .expect(201);
      const [row] = await t.db.select().from(payouts).where(eq(payouts.id, res.body.id));
      await deliverWebhook(t, t.payments.settleTransfer(row!.reference, 'failed')).expect(200);
      expect((await balanceOf(t, earner)).availableKobo).toBe(start);
      const list = await request(t.http).get('/v1/wallet/withdrawals').set(earner.headers).expect(200);
      expect(list.body[0]).toMatchObject({ id: res.body.id, status: 'failed' });
    });

    it('queues one free withdrawal a day and sends it on the daily run', async () => {
      const res = await signed(t, earner)
        .post('/v1/wallet/withdrawals')
        .send({ requestId: randomUUID(), amountKobo: 40_000, speed: 'scheduled' })
        .expect(201);
      expect(res.body).toMatchObject({ status: 'requested', feeKobo: 0, sendKobo: 40_000 });
      const again = await signed(t, earner)
        .post('/v1/wallet/withdrawals')
        .send({ requestId: randomUUID(), amountKobo: 10_000, speed: 'scheduled' })
        .expect(409);
      expect(again.body.error.code).toBe('scheduled_withdrawal_exists');

      await t.jobs.run('payouts.daily');
      const [row] = await t.db.select().from(payouts).where(eq(payouts.id, res.body.id));
      expect(row!.status).toBe('processing');
      expect(t.payments.transfers.get(row!.reference)?.amountKobo).toBe(40_000);
    });

    it('applies the daily limit and the balance', async () => {
      const poor = await signed(t, earner)
        .post('/v1/wallet/withdrawals')
        .send({ requestId: randomUUID(), amountKobo: 4_900_000, speed: 'instant' })
        .expect(422);
      expect(poor.body.error.code).toBe('daily_limit_reached');
      const tooMuch = await signed(t, earner)
        .post('/v1/wallet/withdrawals')
        .send({ requestId: randomUUID(), amountKobo: 1_000_000, speed: 'instant' })
        .expect(409);
      expect(tooMuch.body.error).toMatchObject({
        code: 'insufficient_funds',
        message: "There isn't enough money in your balance for that.",
      });
      const tiny = await signed(t, earner)
        .post('/v1/wallet/withdrawals')
        .send({ requestId: randomUUID(), amountKobo: 5_000, speed: 'scheduled' })
        .expect(422);
      expect(tiny.body.error.code).toBe('withdrawal_too_small');
    });
  });

  describe('reconciliation', () => {
    it('finds no new gap when the ledger and the provider agree, payouts included', async () => {
      const run = async () => {
        const runs = (await t.jobs.run('reconcile.daily')) as Array<{ differenceKobo: number }>;
        await clearReconciliationPauses(t);
        return runs[0]!.differenceKobo;
      };
      const first = await run();
      const buyer = await signIn(t, 'customer');
      await savedCard(t, buyer);
      expect(await run()).toBe(first);

      // A whole payout: requested, sent, confirmed. The provider's transfer fee is accounted for.
      const payee = await signIn(t, 'agent', { firstName: 'Ngozi' });
      await request(t.http).patch('/v1/me').set(payee.headers).send({ lastName: 'Eze' }).expect(200);
      t.payments.accounts.set('044:2222222222', 'EZE NGOZI');
      await signed(t, payee)
        .put('/v1/payout-account')
        .send({ bankCode: '044', accountNumber: '2222222222' })
        .expect(200);
      const errand = await createErrand(t, buyer);
      await act(t, payee, errand.id, 'accept');
      await act(t, payee, errand.id, 'start');
      await act(t, payee, errand.id, 'mark_delivered');
      await act(t, payee, errand.id, 'confirm_pin', { pin: await pin(buyer, errand.id) });
      await t.db
        .update(earningHolds)
        .set({ availableAt: new Date(Date.now() - 1000) })
        .where(eq(earningHolds.userId, payee.userId));
      const out = await signed(t, payee)
        .post('/v1/wallet/withdrawals')
        .send({ requestId: randomUUID(), amountKobo: 100_000, speed: 'instant' })
        .expect(201);
      const [row] = await t.db.select().from(payouts).where(eq(payouts.id, out.body.id));
      await deliverWebhook(t, t.payments.settleTransfer(row!.reference, 'success')).expect(200);
      expect(await run()).toBe(first);
      expect(await trialBalance()).toBe(0);
    });

    it('counts the payments not yet known to be paid or not, which may explain a gap', async () => {
      const check = async () => {
        const runs = (await t.jobs.run('reconcile.daily')) as Array<{ countryCode: string; pendingPayments: number }>;
        await clearReconciliationPauses(t);
        return runs.find((r) => r.countryCode === 'NG')!;
      };
      const before = (await check()).pendingPayments;
      // A customer given an account number for their errand, who hasn't sent the money yet.
      const payer = await signIn(t, 'customer');
      const errand = await createErrand(t, payer, { payWith: 'transfer' });
      const asked = await request(t.http)
        .post(`/v1/errands/${errand.id}/pay`)
        .set(payer.headers)
        .send({ method: 'transfer' })
        .expect(200);
      const waiting = await check();
      expect(waiting.pendingPayments).toBe(before + 1);
      expect(waiting).not.toHaveProperty('pendingDeposits');
      // Paid: nothing waits any more.
      await deliverWebhook(t, t.payments.pay(asked.body.payment.reference)).expect(200);
      expect((await check()).pendingPayments).toBe(before);
    });
  });
});
