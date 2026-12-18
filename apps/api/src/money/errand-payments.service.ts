import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { formatNaira } from '@jiffo/shared';
import { DB, type Db, type Tx } from '../db/database.module';
import { errands, paymentCards, payments, type BankInstructions, type PaymentIntent } from '../db/schema';
import type { CardCharge, PaymentsAdapter } from '../adapters/payments';
import { ApiError, conflict, unavailable, unprocessable } from '../common/errors';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { CountriesService } from '../countries/countries.service';
import { ProvidersService } from '../providers/providers.service';
import { cardExpired } from './cards.service';
import { errandPaid, isTipped } from './errand-money';
import { LedgerService } from './ledger.service';
import { ERRAND_PAYMENT_PREFIX, PaymentsService } from './payments.service';

/** How a card charge for an errand went. */
export type ChargeOutcome =
  /** Taken and recorded: the errand holds it now. */
  | { status: 'paid' }
  /** The errand moved on, or money reached it, since it was found short: nothing was charged. Look again. */
  | { status: 'changed' }
  /** Turned down: by the card's bank, or because its bank wanted the customer and nobody was there to confirm. */
  | { status: 'declined'; reason: string }
  /** The customer's bank wants them to confirm it, on this page. */
  | { status: 'action'; reference: string; actionUrl: string }
  /**
   * Another charge for the errand is going through: `inFlight` while it is with the provider for whoever asked
   * (`acceptingAgentId`: the agent, if it is for an accept), otherwise its answer was lost, and the payments run
   * finds out how it went.
   */
  | { status: 'busy'; inFlight: boolean; acceptingAgentId: string | null }
  /** The provider's answer didn't come: the payments run finds out how it went. */
  | { status: 'unknown' };

type PaymentRow = typeof payments.$inferSelect;

/** Longer than any card charge takes to be answered and recorded: the adapters give up on the provider at 20s. */
const CHARGE_ANSWER_MS = 60_000;

/** A pending card charge still with the provider for whoever asked: its answer neither lost nor overdue. */
const chargeInFlight = (p: PaymentRow) => !p.unansweredAt && Date.now() - p.createdAt.getTime() < CHARGE_ANSWER_MS;

/** How the customer pays for something an errand needs: a saved card, or from their bank. */
export type PayChoice = { method: 'card'; cardId?: string } | { method: 'transfer' } | { method: 'ussd'; bank: string };

/** How asking the customer's bank for a payment went. */
export type BankOutcome =
  /** Asked for: the customer pays as `payment.instructions` say, and it is recorded once the money is in. */
  | { status: 'waiting'; payment: PaymentRow }
  /** The errand moved on, or money reached it, since it was found short: nothing was asked for. Look again. */
  | { status: 'changed' }
  /** The same payment is being asked for this moment. */
  | { status: 'busy' };

/** A payment being asked for that has had no answer this long never got one: it gives way to a new one. */
const ASKING_FOR_MS = 60_000;
/** An account number with less time left than this isn't given out again: a new one is asked for. */
const ACCOUNT_LEFT_MS = 5 * 60_000;

/** A payment from the customer's bank, as they are shown it: how much, what for, and how to pay it. */
export function bankPaymentView(p: PaymentRow) {
  const i = p.instructions;
  return {
    reference: p.reference,
    method: p.method as 'transfer' | 'ussd',
    purpose: p.purpose as 'errand' | 'tip',
    amountKobo: p.amountKobo,
    /** The change to the errand it pays for, made once the money is in. */
    for: p.intent?.event ?? null,
    expiresAt: p.expiresAt,
    transfer:
      i?.method === 'transfer'
        ? { accountNumber: i.accountNumber, accountName: i.accountName, bankName: i.bankName }
        : null,
    ussd: i?.method === 'ussd' ? { code: i.code, bankName: i.bankName } : null,
  };
}
export type BankPaymentView = ReturnType<typeof bankPaymentView>;

/** Something the customer asked for needs money they haven't paid, and there's no card to charge for it. */
export const paymentNeeded = (shortKobo: number) =>
  conflict('payment_needed', `This needs ${formatNaira(shortKobo)} more. Choose how to pay it.`, { shortKobo });

/** Asked of the customer's bank: what they asked for goes ahead once the money is in. */
export const paymentPending = (payment: PaymentRow) =>
  conflict(
    'payment_pending',
    payment.method === 'ussd'
      ? `Dial the code to pay ${formatNaira(payment.amountKobo)}. It goes ahead once the money is in.`
      : `Transfer ${formatNaira(payment.amountKobo)} to the account shown. It goes ahead once the money is in.`,
    { payment: bankPaymentView(payment) },
  );

const sameIntent = (a: PaymentIntent | null, b: PaymentIntent | null) =>
  a === b ||
  (!!a && !!b && a.event === b.event && a.version === b.version && JSON.stringify(a.data) === JSON.stringify(b.data));

/** What a customer is told for a card turned down before it reached their bank. */
const DECLINED: Record<string, string> = {
  card_removed: 'The card for this errand was removed. Pick another card.',
  card_expired: 'Your card has expired. Pick another card.',
  card_unavailable: "This card can't be charged right now. Pick another card.",
};

/** What the customer in front of the app is told when their card didn't pay for what they asked. */
export function chargeRefusal(
  outcome: Exclude<ChargeOutcome, { status: 'paid' }> | Exclude<BankOutcome, { status: 'waiting' }>,
): ApiError {
  switch (outcome.status) {
    case 'declined':
      return conflict('card_declined', DECLINED[outcome.reason] ?? 'Your card was declined. Try another card.', {
        reason: outcome.reason,
      });
    case 'action':
      return conflict('payment_action_required', 'Your bank wants you to confirm this payment.', {
        reference: outcome.reference,
        actionUrl: outcome.actionUrl,
      });
    case 'busy':
      return conflict('errand_being_paid', 'A payment for this errand is going through. Try again in a minute.');
    case 'changed':
      return conflict('errand_changed', 'This errand changed. Refresh and try again.');
    case 'unknown':
      return unavailable('payments_unavailable', 'Payments are not reachable right now. Try again shortly.');
  }
}

/**
 * Charges an errand's saved card, as an errand paid by card needs money: when an agent accepts, a higher price,
 * the item amount, a tip. The charge is claimed under the errand's lock, so two at once never charge it twice,
 * and made outside any transaction, so a slow provider never holds the errand. What it takes is recorded from
 * what the provider says of it (PaymentsService.sync) into the errand's paid account.
 */
@Injectable()
export class ErrandPaymentsService {
  private readonly logger = new Logger(ErrandPaymentsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly ledger: LedgerService,
    private readonly providers: ProvidersService,
    private readonly payments: PaymentsService,
    private readonly countries: CountriesService,
  ) {}

  /** What an errand paid by card holds toward itself, not in its escrows. */
  paidFor(errandId: string, countryCode: string, db: Tx = this.db) {
    return this.ledger.balance(db, errandPaid(errandId), countryCode);
  }

  /**
   * Charges the errand's card (or `cardId`) `amountKobo`. `seen` is the errand as the caller found it short: a
   * charge is made only while it still stands. `present`: the customer is in the app to confirm a charge their
   * bank asks about; with nobody there, such a charge counts as turned down. `acceptingAgentId`: the agent accepting,
   * when that is what it pays for.
   */
  async charge(input: {
    errandId: string;
    purpose: 'errand' | 'tip';
    amountKobo: number;
    seen: { version: number; paidKobo: number };
    present: boolean;
    cardId?: string;
    acceptingAgentId?: string;
  }): Promise<ChargeOutcome> {
    // One waiting on the customer's bank may have been confirmed since: its money counts before another charge.
    const [waiting] = await this.db
      .select({ reference: payments.reference })
      .from(payments)
      .where(this.pendingCharge(input.errandId, true));
    if (waiting) {
      await this.payments
        .sync(waiting.reference)
        .catch((error: Error) => this.logger.warn(`Charge ${waiting.reference} not checked: ${error.message}`));
    }

    type Claim =
      | { outcome: ChargeOutcome }
      | { payment: typeof payments.$inferSelect; card: typeof paymentCards.$inferSelect; via: PaymentsAdapter };
    const claimed = await this.db.transaction(async (tx): Promise<Claim> => {
      const [errand] = await tx.select().from(errands).where(eq(errands.id, input.errandId)).for('update');
      if (!errand || errand.version !== input.seen.version) return { outcome: { status: 'changed' } };
      const paidKobo = await this.ledger.balance(tx, errandPaid(errand.id), errand.countryCode);
      if (paidKobo !== input.seen.paidKobo) return { outcome: { status: 'changed' } };
      // An errand is tipped once. A tip passes straight on to the agent, so the paid balance can't show one came in.
      if (input.purpose === 'tip' && (await isTipped(tx, errand.id))) return { outcome: { status: 'changed' } };
      const cardId = input.cardId ?? errand.cardId;
      const [pending] = await tx.select().from(payments).where(this.pendingCharge(errand.id));
      if (pending) {
        // On its way, or its answer lost: nothing more until the payments run knows how it went.
        if (!pending.checkoutUrl) {
          const inFlight = chargeInFlight(pending);
          return { outcome: { status: 'busy', inFlight, acceptingAgentId: pending.acceptingAgentId } };
        }
        // Waiting for the customer to confirm with their bank: the same one, while they are here for it and it is
        // for the same thing (a different tip, say, is a new charge).
        if (
          input.present &&
          pending.cardId === cardId &&
          pending.purpose === input.purpose &&
          pending.amountKobo === input.amountKobo
        ) {
          return { outcome: { status: 'action', reference: pending.reference, actionUrl: pending.checkoutUrl } };
        }
        // Otherwise it gives way. Confirmed after all, its money is kept with the errand like any other.
        await tx
          .update(payments)
          .set({ status: 'failed', failureReason: 'replaced', completedAt: new Date() })
          .where(eq(payments.id, pending.id));
      }
      const [card] = cardId
        ? await tx
            .select()
            .from(paymentCards)
            .where(
              and(
                eq(paymentCards.id, cardId),
                eq(paymentCards.userId, errand.customerId),
                isNull(paymentCards.removedAt),
              ),
            )
        : [];
      if (!card) return { outcome: { status: 'declined', reason: 'card_removed' } };
      if (cardExpired(card)) return { outcome: { status: 'declined', reason: 'card_expired' } };
      // Only the provider that holds the card's token can charge it.
      const via = this.providers.named('payments', card.provider);
      if (!via) return { outcome: { status: 'declined', reason: 'card_unavailable' } };
      const [payment] = await tx
        .insert(payments)
        .values({
          userId: errand.customerId,
          countryCode: errand.countryCode,
          provider: card.provider,
          reference: `${ERRAND_PAYMENT_PREFIX}${randomUUID()}`,
          email: card.email,
          purpose: input.purpose,
          method: 'card',
          amountKobo: input.amountKobo,
          errandId: errand.id,
          cardId: card.id,
          acceptingAgentId: input.acceptingAgentId ?? null,
        })
        .returning();
      return { payment: payment!, card, via };
    });
    if ('outcome' in claimed) return claimed.outcome;

    const { payment, card, via } = claimed;
    let result: CardCharge;
    try {
      result = await via.chargeCard({
        reference: payment.reference,
        amountKobo: payment.amountKobo,
        token: card.token,
        email: card.email,
      });
    } catch (error) {
      // It may or may not have been taken: left pending, and looked up by its reference.
      this.logger.warn(
        `Charge ${payment.reference} for errand ${input.errandId} unanswered: ${(error as Error).message}`,
      );
      return this.unanswered(payment.id);
    }
    if (result.status === 'failed') {
      await this.closeOpen(payment.id, 'declined');
      return { status: 'declined', reason: result.reason ?? 'declined' };
    }
    if (result.status === 'pending' && result.actionUrl) {
      if (!input.present) {
        // Nobody is there to confirm it with the bank, so it never goes through.
        await this.closeOpen(payment.id, 'needs_action');
        return { status: 'declined', reason: 'needs_action' };
      }
      await this.db.update(payments).set({ checkoutUrl: result.actionUrl }).where(eq(payments.id, payment.id));
      return { status: 'action', reference: payment.reference, actionUrl: result.actionUrl };
    }
    if (result.status === 'pending') return this.unanswered(payment.id);
    // Taken: recorded from what the provider says of it.
    try {
      const synced = await this.payments.sync(payment.reference);
      if (synced?.payment.status === 'succeeded') return { status: 'paid' };
    } catch (error) {
      this.logger.warn(`Charge ${payment.reference} not recorded yet: ${(error as Error).message}`);
    }
    return this.unanswered(payment.id);
  }

  /**
   * A charge whose answer didn't come: marked, so it no longer reads as on its way for whoever asked
   * (chargeInFlight), and left for the payments run.
   */
  private async unanswered(paymentId: string): Promise<ChargeOutcome> {
    await this.db
      .update(payments)
      .set({ unansweredAt: new Date() })
      .where(and(eq(payments.id, paymentId), eq(payments.status, 'pending')))
      .catch((error: Error) => this.logger.warn(`Charge ${paymentId} not marked unanswered: ${error.message}`));
    return { status: 'unknown' };
  }

  /**
   * Asks the payments provider for a payment from the customer's bank toward an errand: an account number to
   * transfer `amountKobo` to, or a code to dial from `bank`. `seen` is the errand as the caller found it: asked for
   * only while it still stands. The same payment asked for again (same amount, purpose and change, still open) is
   * the one given before, so nobody is given a second account after sending money to the first. `intent`: the
   * change it pays for, made once the money is in.
   */
  async startFromBank(input: {
    errandId: string;
    purpose: 'errand' | 'tip';
    method: 'transfer' | 'ussd';
    bank?: string;
    amountKobo: number;
    seen: { version: number; paidKobo: number };
    intent: PaymentIntent | null;
  }): Promise<BankOutcome> {
    // One provider for the whole step: a switch in between must not record another than the one asked.
    const via = this.providers.current('payments');
    let bankName: string | null = null;
    if (input.method === 'ussd') {
      const bank = (await via.ussdBanks()).find((b) => b.code === input.bank);
      if (!bank) {
        throw unprocessable(
          'ussd_bank_not_supported',
          "You can't pay from this bank by USSD. Choose another way to pay.",
        );
      }
      bankName = bank.name;
    }
    type Claim = BankOutcome | { claimed: PaymentRow; countryCode: string };
    const claim = await this.db.transaction(async (tx): Promise<Claim> => {
      const [errand] = await tx.select().from(errands).where(eq(errands.id, input.errandId)).for('update');
      if (!errand || errand.version !== input.seen.version) return { status: 'changed' };
      const paidKobo = await this.ledger.balance(tx, errandPaid(errand.id), errand.countryCode);
      if (paidKobo !== input.seen.paidKobo) return { status: 'changed' };
      const open = await tx
        .select()
        .from(payments)
        .where(
          and(
            eq(payments.errandId, errand.id),
            eq(payments.status, 'pending'),
            eq(payments.method, input.method),
            eq(payments.purpose, input.purpose),
            eq(payments.amountKobo, input.amountKobo),
          ),
        );
      const now = Date.now();
      for (const p of open) {
        if ((p.bank ?? null) !== (input.bank ?? null) || !sameIntent(p.intent, input.intent)) continue;
        if (!p.instructions) {
          if (now - p.createdAt.getTime() < ASKING_FOR_MS) return { status: 'busy' };
          // Its answer never came: nobody was given anything to pay it with.
          await this.closeOpen(p.id, 'not_started', tx);
          continue;
        }
        if (!p.expiresAt || p.expiresAt.getTime() - now > ACCOUNT_LEFT_MS) return { status: 'waiting', payment: p };
      }
      const [payment] = await tx
        .insert(payments)
        .values({
          userId: errand.customerId,
          countryCode: errand.countryCode,
          provider: via.name,
          reference: `${ERRAND_PAYMENT_PREFIX}${randomUUID()}`,
          email: `${errand.customerId}@${this.config.PAYMENT_EMAIL_DOMAIN}`,
          purpose: input.purpose,
          method: input.method,
          amountKobo: input.amountKobo,
          errandId: errand.id,
          bank: input.bank ?? null,
          intent: input.intent,
        })
        .returning();
      return { claimed: payment!, countryCode: errand.countryCode };
    });
    if (!('claimed' in claim)) return claim;

    const { claimed: payment } = claim;
    let instructions: BankInstructions;
    let expiresAt: Date | null = null;
    try {
      if (input.method === 'transfer') {
        const { settings } = await this.countries.currentSettings(claim.countryCode);
        const account = await via.createTransferDeposit({
          reference: payment.reference,
          amountKobo: payment.amountKobo,
          email: payment.email,
          expiresAt: new Date(Date.now() + settings.timers.depositAccountMinutes * 60_000),
        });
        instructions = {
          method: 'transfer',
          accountNumber: account.accountNumber,
          accountName: account.accountName,
          bankName: account.bankName,
        };
        expiresAt = account.expiresAt;
      } else {
        const { code } = await via.startUssdPayment({
          reference: payment.reference,
          amountKobo: payment.amountKobo,
          email: payment.email,
          bank: input.bank!,
        });
        instructions = { method: 'ussd', code, bankName: bankName! };
      }
    } catch (error) {
      // Nobody was given anything to pay it with, so nothing can arrive for it.
      await this.closeOpen(payment.id, 'not_started');
      this.logger.warn(`Bank payment ${payment.reference} not started: ${(error as Error).message}`);
      if (error instanceof ApiError) throw error;
      throw unavailable('payments_unavailable', 'Payments are not reachable right now. Try again shortly.');
    }
    const [row] = await this.db
      .update(payments)
      .set({ instructions, expiresAt })
      .where(eq(payments.id, payment.id))
      .returning();
    return { status: 'waiting', payment: row! };
  }

  /** The errand's card charge still going on, or (`waiting`) only one waiting for the customer's bank. */
  private pendingCharge(errandId: string, waiting = false) {
    return and(
      eq(payments.errandId, errandId),
      eq(payments.status, 'pending'),
      eq(payments.method, 'card'),
      waiting ? isNotNull(payments.checkoutUrl) : undefined,
    );
  }

  private async closeOpen(
    paymentId: string,
    reason: 'declined' | 'needs_action' | 'not_started',
    db: Db | Tx = this.db,
  ) {
    await db
      .update(payments)
      .set({ status: 'failed', failureReason: reason, completedAt: new Date() })
      .where(and(eq(payments.id, paymentId), eq(payments.status, 'pending')));
  }
}
