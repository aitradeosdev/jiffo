import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, count, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { DB, type Db, type Tx } from '../db/database.module';
import { paymentCards, payments, refunds } from '../db/schema';
import type { CardDetails, PaymentStatus } from '../adapters/payments';
import { CountriesService } from '../countries/countries.service';
import { ProvidersService } from '../providers/providers.service';
import { LedgerService } from './ledger.service';
import { RefundsService } from './refunds.service';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A checkout nobody has paid within this long is closed. One paid after all still counts. */
const CLOSE_UNPAID_AFTER_MS = HOUR_MS;
/** When the provider can't be asked about an unpaid checkout, it is closed anyway after this long. */
const GIVE_UP_AFTER_MS = 7 * DAY_MS;
/** Payments closed in one run. */
const BATCH = 50;

type PaymentRow = typeof payments.$inferSelect;

/** Serialises one customer's card changes: saving, removing and choosing the default. */
export const lockCards = (tx: Tx, userId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'card:' + userId}))`);

/**
 * Payments customers make on the provider's checkout, other than the wallet top-ups of before. Each is
 * recorded once, whichever comes first of the provider's webhook and the app asking, and always from what
 * the provider says when asked, never from the webhook's own word.
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly ledger: LedgerService,
    private readonly providers: ProvidersService,
    private readonly countries: CountriesService,
    private readonly refunds: RefundsService,
  ) {}

  /**
   * Asks the provider about a payment, and records it if it went through. `seen` is the provider's word.
   * One closed as unpaid is recorded all the same if it went through after all (the customer tried another
   * card on the same checkout): the money is real. Null for a reference that isn't a payment here.
   */
  async sync(reference: string): Promise<{ payment: PaymentRow; seen: PaymentStatus['status'] } | null> {
    const [payment] = await this.db.select().from(payments).where(eq(payments.reference, reference));
    if (!payment) return null;
    if (payment.status === 'succeeded') return { payment, seen: 'success' };
    // Asked of the provider that took it, even if admin has switched since.
    const via = this.providers.named('payments', payment.provider);
    if (!via) throw new Error(`Payment ${reference} is with ${payment.provider}, which is no longer set up`);
    const seen = await via.verifyPayment(reference);
    if (seen.status !== 'success') return { payment, seen: seen.status };
    const [{ currency }, { settings }] = await Promise.all([
      this.countries.basics(payment.countryCode),
      this.countries.currentSettings(payment.countryCode),
    ]);
    if (seen.currency !== currency) {
      throw new Error(`Payment ${reference} arrived in ${seen.currency}, expected ${currency}`);
    }

    const recorded = await this.db.transaction(async (tx) => {
      await lockCards(tx, payment.userId);
      const [locked] = await tx.select().from(payments).where(eq(payments.id, payment.id)).for('update');
      if (!locked || locked.status === 'succeeded') return null;
      // A card check keeps nothing: all of it is owed back to the customer, and the provider's fee is Jiffo's.
      await this.ledger.post(tx, {
        key: `payment:${locked.id}`,
        kind: locked.purpose,
        countryCode: locked.countryCode,
        currency,
        data: { reference, provider: locked.provider },
        movements: [
          { debit: { type: 'provider_cash' }, credit: { type: 'refunds_in_transit' }, amountKobo: seen.amountKobo },
          { debit: { type: 'provider_fees' }, credit: { type: 'provider_cash' }, amountKobo: seen.feesKobo },
        ],
      });
      const saved = seen.card
        ? await this.saveCard(tx, locked, seen.card, settings.limits.maxSavedCards)
        : { cardId: null, reason: 'not_reusable' as const };
      const [refund] = await tx
        .insert(refunds)
        .values({
          paymentId: locked.id,
          userId: locked.userId,
          countryCode: locked.countryCode,
          provider: locked.provider,
          amountKobo: seen.amountKobo,
          reason: 'card_check',
        })
        .returning({ id: refunds.id });
      const [row] = await tx
        .update(payments)
        .set({
          status: 'succeeded',
          paidKobo: seen.amountKobo,
          feesKobo: seen.feesKobo,
          providerPaymentId: seen.providerId,
          cardId: saved.cardId,
          failureReason: saved.reason,
          completedAt: new Date(),
        })
        .where(eq(payments.id, locked.id))
        .returning();
      return { payment: row!, refundId: refund!.id };
    });
    if (!recorded) {
      const [now] = await this.db.select().from(payments).where(eq(payments.id, payment.id));
      return { payment: now!, seen: 'success' };
    }
    // Sent straight away; if the provider can't take it now, the recurring run tries again.
    await this.refunds
      .send(recorded.refundId)
      .catch((error: Error) => this.logger.warn(`Refund ${recorded.refundId} not sent yet: ${error.message}`));
    return { payment: recorded.payment, seen: 'success' };
  }

  /**
   * Saves the card a payment was made with, once per card: paying with a saved card again finds the one
   * already saved. The first card a customer saves is their default.
   */
  private async saveCard(tx: Tx, payment: PaymentRow, card: CardDetails, maxCards: number) {
    const active = and(eq(paymentCards.userId, payment.userId), isNull(paymentCards.removedAt));
    const [same] = await tx
      .select({ id: paymentCards.id })
      .from(paymentCards)
      .where(and(active, eq(paymentCards.provider, payment.provider), eq(paymentCards.fingerprint, card.fingerprint)));
    if (same) {
      // The same card again: what the provider gave this time is kept, such as a renewed card's new expiry, and
      // the newest token, which is the one that charges it.
      await tx
        .update(paymentCards)
        .set({
          token: card.token,
          brand: card.brand,
          last4: card.last4,
          expMonth: card.expMonth,
          expYear: card.expYear,
          ...(card.bank ? { bank: card.bank } : {}),
          email: payment.email,
        })
        .where(eq(paymentCards.id, same.id));
      return { cardId: same.id, reason: null };
    }
    const [held] = await tx
      .select({ n: count(), defaults: sql<number>`count(*) filter (where ${paymentCards.isDefault})::int` })
      .from(paymentCards)
      .where(active);
    if ((held?.n ?? 0) >= maxCards) return { cardId: null, reason: 'too_many_cards' as const };
    const [saved] = await tx
      .insert(paymentCards)
      .values({
        userId: payment.userId,
        countryCode: payment.countryCode,
        provider: payment.provider,
        token: card.token,
        fingerprint: card.fingerprint,
        brand: card.brand,
        last4: card.last4,
        expMonth: card.expMonth,
        expYear: card.expYear,
        bank: card.bank,
        email: payment.email,
        isDefault: (held?.defaults ?? 0) === 0,
      })
      .returning({ id: paymentCards.id });
    return { cardId: saved!.id, reason: null };
  }

  /**
   * Closes checkouts nobody paid within the hour, after asking the provider one last time. A payment made
   * after that is still recorded when the provider's news of it comes.
   */
  async closeUnpaid() {
    const now = Date.now();
    const giveUp = lt(payments.createdAt, new Date(now - GIVE_UP_AFTER_MS));
    const setUp = this.providers.namesSetUp('payments');
    const stale = await this.db
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.status, 'pending'),
          lt(payments.createdAt, new Date(now - CLOSE_UNPAID_AFTER_MS)),
          // One with a provider whose keys are gone can't be asked: it waits to be closed anyway once it is old,
          // without holding up the rest.
          setUp.length > 0 ? or(inArray(payments.provider, setUp), giveUp) : giveUp,
        ),
      )
      .orderBy(asc(payments.createdAt))
      .limit(BATCH);
    for (const payment of stale) {
      let reason: 'declined' | 'not_paid' = 'not_paid';
      try {
        const synced = await this.sync(payment.reference);
        if (synced?.payment.status !== 'pending') continue;
        if (synced.seen === 'failed') reason = 'declined';
      } catch (error) {
        // The provider can't be asked: tried again next run, and closed all the same once it is old.
        if (payment.createdAt.getTime() > Date.now() - GIVE_UP_AFTER_MS) {
          this.logger.warn(`Payment ${payment.reference} not checked: ${(error as Error).message}`);
          continue;
        }
      }
      await this.db
        .update(payments)
        .set({ status: 'failed', failureReason: reason, completedAt: new Date() })
        .where(and(eq(payments.id, payment.id), eq(payments.status, 'pending')));
    }
  }

  /** Where in the app the provider's checkout sends the customer back to, for the return page. */
  async returnTarget(reference: string) {
    const [payment] = await this.db
      .select({ returnTo: payments.returnTo })
      .from(payments)
      .where(eq(payments.reference, reference));
    if (!payment?.returnTo) return null;
    const url = new URL(payment.returnTo);
    url.searchParams.set('reference', reference);
    return url.toString();
  }
}
