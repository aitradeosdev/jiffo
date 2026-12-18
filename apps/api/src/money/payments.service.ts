import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, count, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { DB, type Db, type Tx } from '../db/database.module';
import { TERMINAL_STATES, type ErrandState } from '@jiffo/shared';
import { errands, paymentCards, payments, refunds, users } from '../db/schema';
import { FakePaymentsAdapter, PaymentsProviderError, type CardDetails, type PaymentStatus } from '../adapters/payments';
import { ENV_ADAPTERS, type Adapters } from '../providers/env-adapters';
import { CountriesService } from '../countries/countries.service';
import { ProvidersService } from '../providers/providers.service';
import { senderIsNamed } from '../common/names';
import { errandPaid, refundErrandPaid, tipAgent } from './errand-money';
import { LedgerService } from './ledger.service';
import { RefundsService } from './refunds.service';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** A checkout nobody has paid within this long is closed. One paid after all still counts. */
const CLOSE_UNPAID_AFTER_MS = HOUR_MS;
/** When the provider can't be asked about an unpaid checkout, it is closed anyway after this long. */
const GIVE_UP_AFTER_MS = 7 * DAY_MS;
/** A card charge whose answer never came is asked about after this. */
const CARD_CHECK_AFTER_MS = 2 * 60_000;
/** ...and closed after this if the provider doesn't show it taken: with nobody to confirm it, it is done at once. */
const CARD_CLOSE_AFTER_MS = 10 * 60_000;
/** Payments closed in one run. */
const BATCH = 50;

type PaymentRow = typeof payments.$inferSelect;

/** The start of the reference of every payment toward an errand: a card charge, a transfer or a USSD code. */
export const ERRAND_PAYMENT_PREFIX = 'je-';

/** A payment toward an errand, just recorded: the errand's state then, and whether it tipped the agent. */
export interface ErrandPaymentRecorded {
  payment: PaymentRow;
  errandStatus: ErrandState;
  tipped: boolean;
}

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
    @Inject(ENV_ADAPTERS) env: Adapters,
  ) {
    // The fake bank of development pays errands' transfers and USSD codes by itself; it then tells this service, as
    // a webhook would.
    if (env.payments instanceof FakePaymentsAdapter) {
      env.payments.whenAutoPaid((reference) => {
        if (!reference.startsWith(ERRAND_PAYMENT_PREFIX)) return;
        this.sync(reference).catch((error: Error) =>
          this.logger.warn(`Auto-pay of ${reference} failed: ${error.message}`),
        );
      });
    }
  }

  /**
   * Told when a payment toward an errand is recorded (ErrandsService): an errand waiting for it goes out to agents,
   * the change it was paid for is made, and an agent tipped is told.
   */
  private errandPaid?: (recorded: ErrandPaymentRecorded) => Promise<unknown>;

  whenErrandPaid(handler: (recorded: ErrandPaymentRecorded) => Promise<unknown>) {
    this.errandPaid = handler;
  }

  /**
   * Asks the provider about a payment, and records it if it went through. `seen` is the provider's word.
   * One closed as unpaid is recorded all the same if it went through after all (the customer tried another
   * card on the same checkout, a charge whose bank was confirmed late): the money is real. Null for a
   * reference that isn't a payment here.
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
    // Read before the transaction: a query on the pool while holding a locked connection could starve it.
    const [{ currency }, { settings }, errandBefore, sender] = await Promise.all([
      this.countries.basics(payment.countryCode),
      this.countries.currentSettings(payment.countryCode),
      payment.errandId
        ? this.db
            .select()
            .from(errands)
            .where(eq(errands.id, payment.errandId))
            .then(([row]) => row)
        : undefined,
      this.sender(payment, seen),
    ]);
    if (seen.currency !== currency) {
      throw new Error(`Payment ${reference} arrived in ${seen.currency}, expected ${currency}`);
    }
    // A tip's hold follows the settings the errand was made under, as a tip from the wallet does.
    const holdHours =
      payment.purpose === 'tip' && errandBefore
        ? (await this.countries.errandSettings(errandBefore)).timers.bronzePayoutHoldHours
        : settings.timers.bronzePayoutHoldHours;

    const recorded = await this.db.transaction(async (tx) => {
      if (payment.purpose === 'card_check') await lockCards(tx, payment.userId);
      // An errand's payment waits for any change to the errand in progress, so its money lands where the errand
      // is now: still running, or ended, and then given straight back.
      const [errand] = payment.errandId
        ? await tx.select().from(errands).where(eq(errands.id, payment.errandId)).for('update')
        : [];
      const [locked] = await tx.select().from(payments).where(eq(payments.id, payment.id)).for('update');
      if (!locked || locked.status === 'succeeded') return null;
      const done =
        locked.purpose === 'card_check'
          ? await this.recordCardCheck(tx, locked, seen, currency, settings.limits.maxSavedCards)
          : await this.recordErrandPayment(tx, locked, errand!, seen, currency, holdHours);
      const [row] = await tx
        .update(payments)
        .set({
          status: 'succeeded',
          paidKobo: seen.amountKobo,
          feesKobo: seen.feesKobo,
          providerPaymentId: seen.providerId,
          cardId: done.cardId,
          failureReason: done.failureReason,
          ...sender,
          completedAt: new Date(),
        })
        .where(eq(payments.id, locked.id))
        .returning();
      // Whatever an errand that has ended holds goes straight back, to its payments, this one now among them: a
      // payment that came late, or a second tip.
      if (errand && TERMINAL_STATES.has(errand.status)) {
        await refundErrandPaid(tx, this.ledger, { errand, currency, key: `payment:${locked.id}:refund` });
      }
      return { payment: row!, refundId: done.refundId, errandStatus: errand?.status ?? null, tipped: done.tipped };
    });
    if (!recorded) {
      const [now] = await this.db.select().from(payments).where(eq(payments.id, payment.id));
      return { payment: now!, seen: 'success' };
    }
    if (recorded.refundId) {
      // Sent straight away; if the provider can't take it now, the recurring run tries again.
      const refundId = recorded.refundId;
      await this.refunds
        .send(refundId)
        .catch((error: Error) => this.logger.warn(`Refund ${refundId} not sent yet: ${error.message}`));
    }
    if (recorded.errandStatus && payment.errandId) {
      const { errandStatus, tipped } = recorded;
      await this.errandPaid?.({ payment: recorded.payment, errandStatus, tipped }).catch((error: Error) =>
        this.logger.warn(`Errand ${payment.errandId} not updated after its payment: ${error.message}`),
      );
    }
    return { payment: recorded.payment, seen: 'success' };
  }

  /**
   * Paid from the bank: the account it came from, and whether its name isn't the customer's, which a fraud check
   * looks at (RiskFlagsService, E6). A card's payment has no sender.
   */
  private async sender(payment: PaymentRow, seen: PaymentStatus) {
    if (payment.method === 'card' || !seen.senderName) return {};
    const [customer] = await this.db
      .select({ firstName: users.firstName, lastName: users.lastName })
      .from(users)
      .where(eq(users.id, payment.userId));
    return {
      senderName: seen.senderName,
      senderBank: seen.senderBank,
      senderMismatch: !senderIsNamed(seen.senderName, customer?.firstName ?? null, customer?.lastName ?? null),
    };
  }

  /** A card check keeps nothing: all of it is owed back to the customer, and the provider's fee is Jiffo's. */
  private async recordCardCheck(tx: Tx, payment: PaymentRow, seen: PaymentStatus, currency: string, maxCards: number) {
    await this.ledger.post(tx, {
      key: `payment:${payment.id}`,
      kind: payment.purpose,
      countryCode: payment.countryCode,
      currency,
      data: { reference: payment.reference, provider: payment.provider },
      movements: [
        { debit: { type: 'provider_cash' }, credit: { type: 'refunds_in_transit' }, amountKobo: seen.amountKobo },
        { debit: { type: 'provider_fees' }, credit: { type: 'provider_cash' }, amountKobo: seen.feesKobo },
      ],
    });
    const saved = seen.card
      ? await this.saveCard(tx, payment, seen.card, maxCards)
      : { cardId: null, reason: 'not_reusable' as const };
    const [refund] = await tx
      .insert(refunds)
      .values({
        paymentId: payment.id,
        userId: payment.userId,
        countryCode: payment.countryCode,
        provider: payment.provider,
        amountKobo: seen.amountKobo,
        reason: 'card_check',
      })
      .returning({ id: refunds.id });
    return { cardId: saved.cardId, failureReason: saved.reason, refundId: refund!.id, tipped: false };
  }

  /**
   * Paid toward an errand, by card or from the bank: kept with it (errand_paid) for its escrows to take, the
   * provider's fee Jiffo's. A tip goes on to the agent; a second tip stays, to go back with the rest.
   */
  private async recordErrandPayment(
    tx: Tx,
    payment: PaymentRow,
    errand: typeof errands.$inferSelect,
    seen: PaymentStatus,
    currency: string,
    holdHours: number,
  ) {
    await this.ledger.post(tx, {
      key: `payment:${payment.id}`,
      kind: payment.method === 'card' ? 'card_payment' : 'bank_payment',
      countryCode: payment.countryCode,
      currency,
      errandId: errand.id,
      data: { reference: payment.reference, provider: payment.provider, purpose: payment.purpose },
      movements: [
        { debit: { type: 'provider_cash' }, credit: errandPaid(errand.id), amountKobo: seen.amountKobo },
        { debit: { type: 'provider_fees' }, credit: { type: 'provider_cash' }, amountKobo: seen.feesKobo },
      ],
    });
    let tipped = false;
    if (payment.purpose === 'tip' && errand.agentId) {
      tipped = await tipAgent(tx, this.ledger, {
        errand: { id: errand.id, countryCode: errand.countryCode, agentId: errand.agentId },
        from: errandPaid(errand.id),
        amountKobo: seen.amountKobo,
        currency,
        tier: errand.agentTier ?? 'bronze',
        holdHours,
      });
    }
    return { cardId: payment.cardId, failureReason: null, refundId: null, tipped };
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
   * Closes checkouts nobody paid within the hour, after asking the provider one last time; and asks after card
   * charges whose answer never came, closing one the provider shows never went through. A payment made after
   * it was closed is still recorded when the provider's news of it comes.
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
          or(
            lt(payments.createdAt, new Date(now - CLOSE_UNPAID_AFTER_MS)),
            and(
              eq(payments.method, 'card'),
              isNull(payments.checkoutUrl),
              lt(payments.createdAt, new Date(now - CARD_CHECK_AFTER_MS)),
            ),
          ),
          // One with a provider whose keys are gone can't be asked: it waits to be closed anyway once it is old,
          // without holding up the rest.
          setUp.length > 0 ? or(inArray(payments.provider, setUp), giveUp) : giveUp,
        ),
      )
      .orderBy(asc(payments.createdAt))
      .limit(BATCH);
    for (const payment of stale) {
      const age = Date.now() - payment.createdAt.getTime();
      // A card charge with nobody to confirm it is done at once at the provider: not taken by now, it never was.
      const closeAfter =
        payment.method === 'card' && !payment.checkoutUrl ? CARD_CLOSE_AFTER_MS : CLOSE_UNPAID_AFTER_MS;
      let reason: 'declined' | 'not_paid' = 'not_paid';
      try {
        const synced = await this.sync(payment.reference);
        if (synced?.payment.status !== 'pending') continue;
        if (synced.seen === 'failed') reason = 'declined';
        else if (age < closeAfter) continue;
      } catch (error) {
        // The provider has no payment under the reference: a charge whose request never reached it.
        const neverMade = error instanceof PaymentsProviderError && error.status === 404 && age >= closeAfter;
        // Otherwise the provider can't be asked: tried again next run, and closed all the same once it is old.
        if (!neverMade && age < GIVE_UP_AFTER_MS) {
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
