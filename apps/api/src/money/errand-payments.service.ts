import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { DB, type Db, type Tx } from '../db/database.module';
import { errands, paymentCards, payments } from '../db/schema';
import type { CardCharge, PaymentsAdapter } from '../adapters/payments';
import { ApiError, conflict, unavailable } from '../common/errors';
import { ProvidersService } from '../providers/providers.service';
import { cardExpired } from './cards.service';
import { errandPaid } from './errand-money';
import { LedgerService } from './ledger.service';
import { PaymentsService } from './payments.service';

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
  /** Another charge for the errand is going through, or its answer was lost: the payments run finds out. */
  | { status: 'busy' }
  /** The provider's answer didn't come: the payments run finds out how it went. */
  | { status: 'unknown' };

/** What a customer is told for a card turned down before it reached their bank. */
const DECLINED: Record<string, string> = {
  card_removed: 'The card for this errand was removed. Pick another card.',
  card_expired: 'Your card has expired. Pick another card.',
  card_unavailable: "This card can't be charged right now. Pick another card.",
};

/** What the customer in front of the app is told when their card didn't pay for what they asked. */
export function chargeRefusal(outcome: Exclude<ChargeOutcome, { status: 'paid' }>): ApiError {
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
    private readonly ledger: LedgerService,
    private readonly providers: ProvidersService,
    private readonly payments: PaymentsService,
  ) {}

  /** What an errand paid by card holds toward itself, not in its escrows. */
  paidFor(errandId: string, countryCode: string, db: Tx = this.db) {
    return this.ledger.balance(db, errandPaid(errandId), countryCode);
  }

  /**
   * Charges the errand's card (or `cardId`) `amountKobo`. `seen` is the errand as the caller found it short: a
   * charge is made only while it still stands. `present`: the customer is in the app to confirm a charge their
   * bank asks about; with nobody there, such a charge counts as turned down.
   */
  async charge(input: {
    errandId: string;
    purpose: 'errand' | 'tip';
    amountKobo: number;
    seen: { version: number; paidKobo: number };
    present: boolean;
    cardId?: string;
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
      const cardId = input.cardId ?? errand.cardId;
      const [pending] = await tx.select().from(payments).where(this.pendingCharge(errand.id));
      if (pending) {
        // On its way, or its answer lost: nothing more until the payments run knows how it went.
        if (!pending.checkoutUrl) return { outcome: { status: 'busy' } };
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
          reference: `je-${randomUUID()}`,
          email: card.email,
          purpose: input.purpose,
          method: 'card',
          amountKobo: input.amountKobo,
          errandId: errand.id,
          cardId: card.id,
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
      return { status: 'unknown' };
    }
    if (result.status === 'failed') {
      await this.close(payment.id, 'declined');
      return { status: 'declined', reason: result.reason ?? 'declined' };
    }
    if (result.status === 'pending' && result.actionUrl) {
      if (!input.present) {
        // Nobody is there to confirm it with the bank, so it never goes through.
        await this.close(payment.id, 'needs_action');
        return { status: 'declined', reason: 'needs_action' };
      }
      await this.db.update(payments).set({ checkoutUrl: result.actionUrl }).where(eq(payments.id, payment.id));
      return { status: 'action', reference: payment.reference, actionUrl: result.actionUrl };
    }
    if (result.status === 'pending') return { status: 'unknown' };
    // Taken: recorded from what the provider says of it.
    try {
      const synced = await this.payments.sync(payment.reference);
      if (synced?.payment.status === 'succeeded') return { status: 'paid' };
    } catch (error) {
      this.logger.warn(`Charge ${payment.reference} not recorded yet: ${(error as Error).message}`);
    }
    return { status: 'unknown' };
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

  private async close(paymentId: string, reason: 'declined' | 'needs_action') {
    await this.db
      .update(payments)
      .set({ status: 'failed', failureReason: reason, completedAt: new Date() })
      .where(and(eq(payments.id, paymentId), eq(payments.status, 'pending')));
  }
}
