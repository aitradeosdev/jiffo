import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, count, desc, eq, gt, isNull, ne, or } from 'drizzle-orm';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { DB, type Db, type Tx } from '../db/database.module';
import { paymentCards, payments } from '../db/schema';
import type { PaymentStatus } from '../adapters/payments';
import type { AuthContext } from '../auth/auth.types';
import { badRequest, conflict, notFound, tooMany, unavailable } from '../common/errors';
import { CountriesService } from '../countries/countries.service';
import { ProvidersService } from '../providers/providers.service';
import { lockCards, PaymentsService } from './payments.service';

const DAY_MS = 86_400_000;
/** A check whose checkout the provider couldn't open. */
const CHECKOUT_FAILED = 'checkout_failed';

type CardRow = typeof paymentCards.$inferSelect;
type PaymentRow = typeof payments.$inferSelect;

/** Past the end of its expiry month: it can't be charged, so the customer adds it again. */
export const cardExpired = (c: Pick<CardRow, 'expMonth' | 'expYear'>) =>
  Date.UTC(c.expYear, c.expMonth, 1) <= Date.now();

/** What the app is shown of a card: never what charges it. */
export const cardView = (c: CardRow) => ({
  id: c.id,
  brand: c.brand,
  last4: c.last4,
  expMonth: c.expMonth,
  expYear: c.expYear,
  bank: c.bank,
  isDefault: c.isDefault,
  expired: cardExpired(c),
});

/**
 * Where the provider's checkout may send a customer back to: the customer app, and outside production its web
 * build on this machine. Anything else would make our return page an open redirect.
 */
export function returnAllowed(returnTo: string, production: boolean) {
  let url: URL;
  try {
    url = new URL(returnTo);
  } catch {
    return false;
  }
  if (url.protocol === 'jiffo:') return true;
  return !production && url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}

/**
 * Customers' saved cards, kept as the payment providers' tokens. A card is saved from a small payment on the
 * provider's own checkout (the card details never touch Jiffo), and that payment goes straight back.
 */
@Injectable()
export class CardsService {
  private readonly logger = new Logger(CardsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly providers: ProvidersService,
    private readonly payments: PaymentsService,
    private readonly countries: CountriesService,
  ) {}

  /** The banks a customer can pay from by USSD, with the payments provider in use. */
  async ussdBanks() {
    return { banks: await this.providers.current('payments').ussdBanks() };
  }

  /** The default card first, then the newest. */
  async list(auth: AuthContext) {
    const rows = await this.db
      .select()
      .from(paymentCards)
      .where(and(eq(paymentCards.userId, auth.userId), isNull(paymentCards.removedAt)))
      .orderBy(desc(paymentCards.isDefault), desc(paymentCards.createdAt));
    return { cards: rows.map(cardView) };
  }

  /**
   * Opens the provider's checkout for the card check: a small payment (₦50 unless admin says otherwise), given
   * straight back. `requestKey`, when the app sends one, makes a repeated tap open the same checkout.
   */
  async startCheck(auth: AuthContext, returnTo: string, requestKey?: string) {
    if (!returnAllowed(returnTo, this.config.NODE_ENV === 'production')) {
      throw badRequest('return_not_allowed', 'The checkout can only send you back to the Jiffo app');
    }
    const { limits } = (await this.countries.currentSettings(auth.countryCode)).settings;
    const reference = `jc-${randomUUID()}`;
    const email = `${auth.userId}@${this.config.PAYMENT_EMAIL_DOMAIN}`;
    // One provider for the whole step: a switch in between must not record another than the one used.
    const via = this.providers.current('payments');
    // The lock covers only the checks and a placeholder row: the provider is asked after, outside the
    // transaction, so a slow provider never holds a database connection.
    const claimed = await this.db.transaction(async (tx) => {
      await lockCards(tx, auth.userId);
      if (requestKey) {
        const [same] = await tx
          .select()
          .from(payments)
          .where(and(eq(payments.userId, auth.userId), eq(payments.requestKey, requestKey)));
        if (same) {
          if (same.purpose !== 'card_check') {
            throw conflict('request_reused', 'This request was already used for another payment');
          }
          return { row: same, repeat: true };
        }
      }
      const [held] = await tx
        .select({ n: count() })
        .from(paymentCards)
        .where(and(eq(paymentCards.userId, auth.userId), isNull(paymentCards.removedAt)));
      if ((held?.n ?? 0) >= limits.maxSavedCards) {
        throw conflict(
          'too_many_cards',
          `You can save up to ${limits.maxSavedCards} cards. Remove one to add another.`,
        );
      }
      // A checkout the provider never opened tried no card, so it doesn't count.
      const [tried] = await tx
        .select({ n: count() })
        .from(payments)
        .where(
          and(
            eq(payments.userId, auth.userId),
            eq(payments.purpose, 'card_check'),
            gt(payments.createdAt, new Date(Date.now() - DAY_MS)),
            or(isNull(payments.failureReason), ne(payments.failureReason, CHECKOUT_FAILED)),
          ),
        );
      // So adding a card can't be used to test stolen ones in bulk.
      if ((tried?.n ?? 0) >= limits.cardChecksPerDay) {
        throw tooMany('too_many_card_checks', 'Too many cards tried today. Try again tomorrow.');
      }
      const [placeholder] = await tx
        .insert(payments)
        .values({
          userId: auth.userId,
          countryCode: auth.countryCode,
          provider: via.name,
          reference,
          email,
          purpose: 'card_check',
          method: 'checkout',
          amountKobo: limits.cardCheckKobo,
          returnTo,
          requestKey,
        })
        .returning();
      return { row: placeholder!, repeat: false };
    });
    if (claimed.repeat) return this.checkoutOf(claimed.row);

    let started: { checkoutUrl: string };
    try {
      started = await via.startCardPayment({
        reference,
        amountKobo: claimed.row.amountKobo,
        email,
        callbackUrl: `${this.config.PUBLIC_API_URL}/v1/payments/return`,
      });
    } catch (error) {
      await this.db
        .update(payments)
        .set({ status: 'failed', failureReason: CHECKOUT_FAILED, completedAt: new Date() })
        .where(eq(payments.id, claimed.row.id));
      this.logger.warn(`Checkout for ${reference} not opened: ${(error as Error).message}`);
      throw unavailable('payments_unavailable', 'Payments are not reachable right now. Try again shortly.');
    }
    const [row] = await this.db
      .update(payments)
      .set({ checkoutUrl: started.checkoutUrl })
      .where(eq(payments.id, claimed.row.id))
      .returning();
    return this.checkoutOf(row!);
  }

  private checkoutOf(row: PaymentRow) {
    if (!row.checkoutUrl) {
      // The first tap is still opening it, or the provider couldn't be reached for it.
      if (row.status === 'pending') throw conflict('card_check_in_progress', 'Still opening the checkout. Try again.');
      throw unavailable('payments_unavailable', 'Payments are not reachable right now. Try again shortly.');
    }
    return { reference: row.reference, checkoutUrl: row.checkoutUrl, amountKobo: row.amountKobo };
  }

  /**
   * The app back from the checkout: saved, still pending, or failed with why (declined, not_paid,
   * not_reusable, too_many_cards). Asks the provider when the webhook hasn't settled it yet.
   */
  async confirm(auth: AuthContext, reference: string) {
    const [payment] = await this.db
      .select()
      .from(payments)
      .where(
        and(eq(payments.reference, reference), eq(payments.userId, auth.userId), eq(payments.purpose, 'card_check')),
      );
    if (!payment) throw notFound('card_check_not_found', 'Card check not found');
    let current = payment;
    let seen: PaymentStatus['status'] | null = null;
    if (payment.status !== 'succeeded') {
      try {
        const synced = await this.payments.sync(reference);
        if (synced) ({ payment: current, seen } = synced);
      } catch (error) {
        // The provider can't be asked: shown as still pending, and the webhook settles it.
        this.logger.warn(`Could not check card payment ${reference}: ${(error as Error).message}`);
      }
    }
    if (current.status === 'succeeded') {
      if (!current.cardId) return { status: 'failed' as const, reason: current.failureReason ?? 'not_reusable' };
      const [card] = await this.db.select().from(paymentCards).where(eq(paymentCards.id, current.cardId));
      return { status: 'saved' as const, card: cardView(card!) };
    }
    if (current.status === 'failed') return { status: 'failed' as const, reason: current.failureReason ?? 'not_paid' };
    if (seen === 'failed') return { status: 'failed' as const, reason: 'declined' };
    return { status: 'pending' as const };
  }

  /** The customer's card to pay an errand with: the one named, else their default. */
  async payable(auth: AuthContext, cardId?: string) {
    const [card] = await this.db
      .select()
      .from(paymentCards)
      .where(
        and(
          eq(paymentCards.userId, auth.userId),
          isNull(paymentCards.removedAt),
          cardId ? eq(paymentCards.id, cardId) : eq(paymentCards.isDefault, true),
        ),
      );
    if (!card)
      throw cardId ? notFound('card_not_found', 'Card not found') : conflict('no_card', 'Add a card to pay with');
    if (cardExpired(card)) throw conflict('card_expired', 'This card has expired. Add it again, or pay with another.');
    return card;
  }

  /** Removes a card; the newest card left becomes the default. The provider is told to stop it, where it can. */
  async remove(auth: AuthContext, cardId: string) {
    const removed = await this.db.transaction(async (tx) => {
      await lockCards(tx, auth.userId);
      const card = await this.activeCard(tx, auth, cardId);
      await tx
        .update(paymentCards)
        .set({ removedAt: new Date(), isDefault: false })
        .where(eq(paymentCards.id, card.id));
      if (card.isDefault) {
        const [next] = await tx
          .select({ id: paymentCards.id })
          .from(paymentCards)
          .where(and(eq(paymentCards.userId, auth.userId), isNull(paymentCards.removedAt)))
          .orderBy(desc(paymentCards.createdAt))
          .limit(1);
        if (next) await tx.update(paymentCards).set({ isDefault: true }).where(eq(paymentCards.id, next.id));
      }
      return card;
    });
    // Gone from Jiffo either way: nothing here charges it again, whatever the provider says.
    const via = this.providers.named('payments', removed.provider);
    await via
      ?.forgetCard(removed.token)
      .catch((error: Error) =>
        this.logger.warn(`${removed.provider} not told card ${removed.id} was removed: ${error.message}`),
      );
    return this.list(auth);
  }

  async makeDefault(auth: AuthContext, cardId: string) {
    await this.db.transaction(async (tx) => {
      await lockCards(tx, auth.userId);
      const card = await this.activeCard(tx, auth, cardId);
      await tx
        .update(paymentCards)
        .set({ isDefault: false })
        .where(and(eq(paymentCards.userId, auth.userId), eq(paymentCards.isDefault, true)));
      await tx.update(paymentCards).set({ isDefault: true }).where(eq(paymentCards.id, card.id));
    });
    return this.list(auth);
  }

  private async activeCard(tx: Tx, auth: AuthContext, cardId: string) {
    const [card] = await tx
      .select()
      .from(paymentCards)
      .where(and(eq(paymentCards.id, cardId), eq(paymentCards.userId, auth.userId), isNull(paymentCards.removedAt)))
      .for('update');
    if (!card) throw notFound('card_not_found', 'Card not found');
    return card;
  }
}
