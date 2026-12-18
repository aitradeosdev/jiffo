import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import { formatNaira } from '@jiffo/shared';
import { DB, type Db } from '../db/database.module';
import { payments, refunds } from '../db/schema';
import { NOT_NOW, PaymentsProviderError, type PaymentsAdapter, type RefundStatus } from '../adapters/payments';
import { AlertsService } from '../alerts/alerts.service';
import { CountriesService } from '../countries/countries.service';
import { ProvidersService } from '../providers/providers.service';
import { LedgerService } from './ledger.service';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** How long one run may hold a refund it is sending before another may take it over. */
const SEND_LEASE_MS = 2 * MINUTE_MS;
/** A refund on its way is asked about this often, for when the provider's news of it doesn't come. */
const CHECK_EVERY_MS = 6 * HOUR_MS;
/** Providers take 3 to 10 working days. Longer than this, and a person looks. */
const SLOW_AFTER_MS = 14 * DAY_MS;
/** Refunds sent, or asked about, in one run. */
const BATCH = 50;

type RefundRow = typeof refunds.$inferSelect;
type PaymentRow = typeof payments.$inferSelect;

/**
 * Whether one of a payment's refunds is being handed over right now. It may not have its id yet, so what the
 * provider lists can't be told apart from it: nothing is taken over until the next news or run.
 */
const isSending = (open: RefundRow[]) =>
  open.some((r) => r.status === 'requested' && r.sendingUntil !== null && r.sendingUntil > new Date());

/**
 * Money going back to customers through the provider that took it, to wherever it came from. Until the
 * provider says it is back with the customer, it is owed to them (refunds_in_transit). A refund carries no
 * reference of ours at the provider, so an answer lost on the way is looked for before it is asked again:
 * the money never goes back twice.
 */
@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly ledger: LedgerService,
    private readonly providers: ProvidersService,
    private readonly alerts: AlertsService,
    private readonly countries: CountriesService,
  ) {}

  /**
   * The recurring run: sends refunds still waiting, asks after ones on their way whose news hasn't come, and
   * now and then looks at the provider for ones it turned down, in case one was made for them after all. Only
   * refunds whose provider can be asked are taken: those left with one whose keys are gone wait for them.
   */
  async run() {
    const now = new Date();
    const setUp = this.providers.namesSetUp('payments');
    if (setUp.length === 0) return;
    const waiting = await this.db
      .select({ id: refunds.id })
      .from(refunds)
      .where(
        and(
          eq(refunds.status, 'requested'),
          inArray(refunds.provider, setUp),
          or(isNull(refunds.sendingUntil), lt(refunds.sendingUntil, now)),
        ),
      )
      // The least tried first: one the provider keeps putting off doesn't hold up the rest.
      .orderBy(asc(refunds.attempts), asc(refunds.createdAt))
      .limit(BATCH);
    for (const { id } of waiting) {
      await this.send(id).catch((error: Error) => this.logger.warn(`Refund ${id} not sent: ${error.message}`));
    }
    const due = await this.db
      .select()
      .from(refunds)
      .where(
        and(
          inArray(refunds.status, ['pending', 'failed']),
          inArray(refunds.provider, setUp),
          or(isNull(refunds.checkedAt), lt(refunds.checkedAt, new Date(now.getTime() - CHECK_EVERY_MS))),
        ),
      )
      .orderBy(sql`${refunds.checkedAt} asc nulls first`)
      .limit(BATCH);
    for (const refund of due) {
      const work = refund.status === 'pending' ? this.check(refund) : this.lookFor(refund);
      await work.catch((error: Error) => this.logger.warn(`Refund ${refund.id} not checked: ${error.message}`));
    }
  }

  /** Hands a refund to the provider. Claimed first, so two runs never send it at once. */
  async send(refundId: string) {
    const now = new Date();
    const lease = new Date(now.getTime() + SEND_LEASE_MS);
    const [claimed] = await this.db
      .update(refunds)
      .set({ sendingUntil: lease })
      .where(
        and(
          eq(refunds.id, refundId),
          eq(refunds.status, 'requested'),
          or(isNull(refunds.sendingUntil), lt(refunds.sendingUntil, now)),
        ),
      )
      .returning();
    if (!claimed) return;
    try {
      await this.sendClaimed(claimed);
    } finally {
      // Only this run's claim is let go: a run that took over after it ran out keeps its own.
      await this.db
        .update(refunds)
        .set({ sendingUntil: null })
        .where(and(eq(refunds.id, refundId), eq(refunds.sendingUntil, lease)));
    }
  }

  private async sendClaimed(refund: RefundRow) {
    // Only the provider that took the payment can give it back. Its keys gone: the refund waits for them.
    const via = this.providers.named('payments', refund.provider);
    if (!via) {
      this.logger.warn(`Refund ${refund.id} waits: ${refund.provider} is not set up`);
      return;
    }
    const payment = await this.paymentOf(refund.paymentId);
    // An earlier try's answer was lost, so the provider may have made it already: looked for before asking again.
    if (refund.attempts > 0 && (await this.adopt(refund, payment, via))) return;

    const [counted] = await this.db
      .update(refunds)
      .set({ attempts: sql`${refunds.attempts} + 1` })
      .where(eq(refunds.id, refund.id))
      .returning({ attempts: refunds.attempts });
    const attempt = counted?.attempts ?? 1;
    let made: { refundId: string; status: RefundStatus };
    try {
      made = await via.refund({
        reference: payment.reference,
        providerId: payment.providerPaymentId,
        amountKobo: refund.amountKobo,
      });
    } catch (error) {
      const message = (error as Error).message;
      const refused =
        error instanceof PaymentsProviderError &&
        error.status >= 400 &&
        error.status < 500 &&
        !NOT_NOW.has(error.status);
      // Refused on the first try: the provider never made it, and won't. A person takes it from here.
      if (refused && attempt === 1) return this.fail(refund.id, message);
      // Refused after a try whose answer was lost, and that try isn't to be found: it may still be why. It is
      // not asked for again; a person checks, and a refund the provider shows for it later closes it.
      if (refused) return this.fail(refund.id, message, 'unclear');
      // Otherwise left as requested: the next run looks for it at the provider, then asks again.
      this.logger.warn(`Refund ${refund.id} not sent yet: ${message}`);
      return;
    }
    await this.db
      .update(refunds)
      .set({ status: 'pending', providerRefundId: made.refundId, sentAt: new Date() })
      .where(and(eq(refunds.id, refund.id), eq(refunds.status, 'requested')));
    await this.apply(refund.id, made.status, made.status);
  }

  /**
   * Takes a refund the provider holds for the payment, and Jiffo doesn't know, as this one: one whose answer was
   * lost, or one finance made by hand in the provider's dashboard after this one failed.
   */
  private async adopt(refund: RefundRow, payment: PaymentRow, via: PaymentsAdapter) {
    const listed = await via.listRefunds({ reference: payment.reference, providerId: payment.providerPaymentId });
    const known = await this.db
      .select({ id: refunds.providerRefundId })
      .from(refunds)
      .where(and(eq(refunds.paymentId, payment.id), isNotNull(refunds.providerRefundId)));
    const ours = new Set(known.map((r) => r.id));
    const found = listed.find((r) => !ours.has(r.refundId) && r.amountKobo === refund.amountKobo);
    if (!found) return false;
    const [taken] = await this.db
      .update(refunds)
      .set({
        status: 'pending',
        providerRefundId: found.refundId,
        sentAt: refund.sentAt ?? new Date(),
        failureReason: null,
        completedAt: null,
      })
      .where(and(eq(refunds.id, refund.id), inArray(refunds.status, ['requested', 'failed'])))
      .returning();
    if (!taken) return false;
    this.logger.log(`Refund ${refund.id} found at ${refund.provider} as ${found.refundId}`);
    await this.apply(refund.id, found.status, found.status);
    return true;
  }

  /**
   * The provider's news of a refund from a payment: everything given back from that payment is brought up to
   * date. Throws while the provider can't be asked, so the webhook comes again.
   */
  async syncPayment(reference: string) {
    const [payment] = await this.db.select().from(payments).where(eq(payments.reference, reference));
    if (!payment) {
      this.logger.warn(`Refund news for unknown payment ${reference}`);
      return;
    }
    const via = this.providers.named('payments', payment.provider);
    if (!via) throw new Error(`Payment ${reference} is with ${payment.provider}, which is no longer set up`);
    const open = await this.db
      .select()
      .from(refunds)
      .where(and(eq(refunds.paymentId, payment.id), inArray(refunds.status, ['requested', 'pending', 'failed'])))
      .orderBy(asc(refunds.createdAt));
    const sending = isSending(open);
    for (const refund of open) {
      if (refund.status === 'pending' && refund.providerRefundId) await this.check(refund, via);
      else if (refund.status === 'requested' && refund.attempts > 0) await this.send(refund.id);
      else if (refund.status === 'failed' && !sending) await this.adopt(refund, payment, via);
    }
  }

  /**
   * A refund the provider turned down, looked for at the provider now and then: one made for it after all
   * (by finance in the dashboard, or by a try whose answer was lost) closes it, even if that news never came.
   */
  private async lookFor(refund: RefundRow) {
    const via = this.providers.named('payments', refund.provider);
    if (!via) return;
    await this.db.update(refunds).set({ checkedAt: new Date() }).where(eq(refunds.id, refund.id));
    const payment = await this.paymentOf(refund.paymentId);
    const open = await this.db
      .select()
      .from(refunds)
      .where(and(eq(refunds.paymentId, payment.id), eq(refunds.status, 'requested')));
    if (isSending(open)) return;
    await this.adopt(refund, payment, via);
  }

  /** Asks the provider where a refund on its way is. */
  private async check(refund: RefundRow, via = this.providers.named('payments', refund.provider)) {
    if (!via || !refund.providerRefundId) return;
    await this.db.update(refunds).set({ checkedAt: new Date() }).where(eq(refunds.id, refund.id));
    const seen = await via.verifyRefund(refund.providerRefundId);
    await this.apply(refund.id, seen.status, seen.reason ?? seen.status);
    // A bank transfer's refund can't find its way back by itself: the provider holds it until it is given the
    // customer's account, so somebody has to ask them for it now, not in two weeks.
    if (seen.status === 'pending' && seen.needsAccount) {
      const payment = await this.paymentOf(refund.paymentId);
      await this.alerts.raise({
        countryCode: refund.countryCode,
        kind: 'refund_needs_account',
        dedupeKey: refund.id,
        message: `${refund.provider} is holding a refund of ${formatNaira(refund.amountKobo)} from payment ${payment.reference} until it is given the customer's bank account. Ask the customer for the account the money came from, and enter it on the refund in the ${refund.provider} dashboard.`,
        data: { refundId: refund.id, paymentId: refund.paymentId, reference: payment.reference },
      });
    }
    if (seen.status === 'pending' && refund.sentAt && refund.sentAt.getTime() < Date.now() - SLOW_AFTER_MS) {
      const payment = await this.paymentOf(refund.paymentId);
      await this.alerts.raise({
        countryCode: refund.countryCode,
        kind: 'refund_slow',
        dedupeKey: refund.id,
        message: `A refund of ${formatNaira(refund.amountKobo)} from payment ${payment.reference} has been on its way at ${refund.provider} for over two weeks (${seen.reason ?? 'pending'}). Check it in the dashboard.`,
        data: { refundId: refund.id, paymentId: refund.paymentId, reference: payment.reference },
      });
    }
  }

  private async apply(refundId: string, status: RefundStatus, reason: string) {
    if (status === 'processed') await this.complete(refundId);
    if (status === 'failed') await this.fail(refundId, reason);
  }

  /** Back with the customer: no longer owed, and gone from the provider's balance. */
  private async complete(refundId: string) {
    const [refund] = await this.db.select().from(refunds).where(eq(refunds.id, refundId));
    if (!refund || refund.status === 'processed') return;
    const { currency } = await this.countries.basics(refund.countryCode);
    await this.db.transaction(async (tx) => {
      const [locked] = await tx.select().from(refunds).where(eq(refunds.id, refundId)).for('update');
      if (!locked || locked.status === 'processed') return;
      await this.ledger.post(tx, {
        key: `refund:${locked.id}`,
        kind: 'refund',
        countryCode: locked.countryCode,
        currency,
        data: { paymentId: locked.paymentId, provider: locked.provider, providerRefundId: locked.providerRefundId },
        movements: [
          { debit: { type: 'refunds_in_transit' }, credit: { type: 'provider_cash' }, amountKobo: locked.amountKobo },
        ],
      });
      await tx
        .update(refunds)
        .set({ status: 'processed', failureReason: null, completedAt: new Date() })
        .where(eq(refunds.id, locked.id));
    });
    // Given the customer's account, it went: nothing more for anyone to do.
    await this.alerts.settle(refund.countryCode, 'refund_needs_account', refund.id, 'The refund went through');
  }

  /**
   * The provider couldn't give it back. It is still owed to the customer, so nothing moves and it isn't asked
   * for again: finance refunds it by hand in the provider's dashboard, and that refund, once the provider shows
   * it, closes this one. `unclear`: refused on a retry after an earlier try whose answer was lost, which the
   * provider doesn't list but may still have made, so finance checks before refunding.
   */
  private async fail(refundId: string, reason: string, how: 'refused' | 'unclear' = 'refused') {
    const [failed] = await this.db
      .update(refunds)
      .set({ status: 'failed', failureReason: reason, completedAt: new Date() })
      .where(and(eq(refunds.id, refundId), inArray(refunds.status, ['requested', 'pending'])))
      .returning();
    if (!failed) return;
    const payment = await this.paymentOf(failed.paymentId);
    const amount = formatNaira(failed.amountKobo);
    await this.alerts.raise({
      countryCode: failed.countryCode,
      kind: how === 'unclear' ? 'refund_unclear' : 'refund_failed',
      dedupeKey: failed.id,
      message:
        how === 'unclear'
          ? `${failed.provider} refused to give back ${amount} from payment ${payment.reference} on a retry (${reason}), and doesn't list the earlier try, which may have gone through all the same. Check the payment in the ${failed.provider} dashboard, and refund it there if nothing went back; Jiffo closes this once ${failed.provider} shows a refund for it.`
          : `${failed.provider} couldn't give back ${amount} from payment ${payment.reference}: ${reason}. It is still owed to the customer. Refund it in the ${failed.provider} dashboard; Jiffo closes this once ${failed.provider} shows that refund.`,
      data: { refundId: failed.id, paymentId: failed.paymentId, reference: payment.reference, reason },
    });
  }

  private async paymentOf(paymentId: string) {
    const [payment] = await this.db.select().from(payments).where(eq(payments.id, paymentId));
    if (!payment) throw new Error(`Refund for missing payment ${paymentId}`);
    return payment;
  }
}
