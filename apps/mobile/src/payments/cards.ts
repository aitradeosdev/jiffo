/**
 * Saved cards, as the API shows them: never what charges a card, only its brand, last four digits and expiry.
 * Plain TypeScript, so it runs in tests without React Native.
 */
import { ApiError } from '../api/client';
import { naira } from '../money';

export interface SavedCard {
  id: string;
  /** Lower case: visa, mastercard, verve and so on. */
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  bank: string | null;
  isDefault: boolean;
  expired: boolean;
}

/** The small payment that saves a card, on the provider's own page, given straight back. */
export interface CardCheck {
  reference: string;
  checkoutUrl: string;
  amountKobo: number;
}

export type ConfirmResult =
  { status: 'saved'; card: SavedCard } | { status: 'pending' } | { status: 'failed'; reason: string };

/** Where the payment page sends the customer back to (the API's payments/return page links there). */
export const CARD_RETURN_PATH = 'payment-done';

const BRANDS: Record<string, string> = { mastercard: 'Mastercard', visa: 'Visa', verve: 'Verve' };

export function brandName(brand: string) {
  const known = BRANDS[brand.toLowerCase()];
  if (known) return known;
  const words = brand.trim().split(/\s+/).filter(Boolean);
  return words.length ? words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join(' ') : 'Card';
}

export const cardLabel = (card: Pick<SavedCard, 'brand' | 'last4'>) => `${brandName(card.brand)} •••• ${card.last4}`;

const expiry = (card: Pick<SavedCard, 'expMonth' | 'expYear'>) =>
  `${String(card.expMonth).padStart(2, '0')}/${String(card.expYear % 100).padStart(2, '0')}`;

/** The line under a card: when it runs out, and whether errands use it first. */
export function cardNote(card: SavedCard) {
  if (card.expired) return `Expired ${expiry(card)}. Add it again with its new date`;
  return `Expires ${expiry(card)}${card.isDefault ? ' · Default' : ''}`;
}

/** What a check is told against: what it cost, and how many cards can be kept (null before settings load). */
export interface CheckTerms {
  amountKobo: number;
  maxCards: number | null;
}

function failedText(reason: string, { amountKobo, maxCards }: CheckTerms) {
  const back = naira(amountKobo);
  switch (reason) {
    case 'declined':
      return 'Your bank declined the card. Try another card, or ask your bank why.';
    case 'not_paid':
      return "The payment wasn't finished, so no card was saved. Try again when you're ready.";
    case 'not_reusable':
      return `This card can't be saved for later payments, so nothing was saved. The ${back} is on its way back to you. Try another card.`;
    case 'too_many_cards':
      return `You already have ${maxCards ? `${maxCards} cards saved` : 'as many cards saved as you can'}. Remove one, then add this one again. The ${back} is on its way back.`;
    default:
      return "The card couldn't be saved. Try again, or try another card.";
  }
}

/** What the screen says once the payment page is closed. */
export function checkOutcome(
  result: ConfirmResult,
  terms: CheckTerms,
): { tone: 'brandInk' | 'danger' | 'ink2'; text: string } {
  if (result.status === 'saved') {
    return {
      tone: 'brandInk',
      text: `${cardLabel(result.card)} saved. The ${naira(terms.amountKobo)} check is on its way back to you.`,
    };
  }
  if (result.status === 'failed') return { tone: 'danger', text: failedText(result.reason, terms) };
  return {
    tone: 'ink2',
    text: "We're waiting to hear from the payment page. If you paid, your card shows here in a minute.",
  };
}

/**
 * Whether the next tap of Add repeats a request that went wrong, with the same key (one checkout), or asks
 * afresh: repeated only when no answer came, or the first is still opening the page. Any other answer was
 * final for that key, and repeating it would only bring the same answer back.
 */
export const repeatsCheck = (error: unknown) =>
  error instanceof ApiError && (error.status === 0 || error.code === 'card_check_in_progress');

/**
 * Asks for the page that adds a card, with one key per tap of Add, so a repeat of the same request opens the same
 * page: a new key once an answer came, the same one when none did or the page is still opening (repeatsCheck).
 */
export function cardCheckStarter(newKey: () => string) {
  let key = newKey();
  return async (ask: (requestId: string) => Promise<CardCheck>) => {
    try {
      const check = await ask(key);
      key = newKey();
      return check;
    } catch (e) {
      if (!repeatsCheck(e)) key = newKey();
      throw e;
    }
  };
}

/**
 * The list with a card just saved in it, where the API lists it (the default first, then the newest), so it can be
 * shown and chosen before the list loads again, or if that fails.
 */
export function withCard(cards: SavedCard[], card: SavedCard): SavedCard[] {
  const others = cards
    .filter((c) => c.id !== card.id)
    .map((c) => (card.isDefault && c.isDefault ? { ...c, isDefault: false } : c));
  if (card.isDefault) return [card, ...others];
  return [...others.filter((c) => c.isDefault), card, ...others.filter((c) => !c.isDefault)];
}

/** What adding a card costs, and how many can be kept, as admin set them. */
export interface CardRules {
  checkKobo: number;
  maxSaved: number;
}

/** The line under Add a card: what the check costs, or that no more fit (expired cards count until removed). */
export function addCardNote(rules: CardRules | null, saved: number) {
  if (!rules) return 'Pay with a debit card';
  if (saved >= rules.maxSaved)
    return `You can save up to ${rules.maxSaved} cards. Remove one in Account to add another`;
  return `We check it with ${naira(rules.checkKobo)} and give it straight back`;
}

const TRIES = 4;
const EVERY_MS = 2_000;

/**
 * Asks how a payment went, a few more times while it is still pending: the page can close a moment before
 * the payment is done. The API asks the provider each time, so no webhook needs to have come.
 */
export async function settleCheck<T extends { status: string }>(
  confirm: () => Promise<T>,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<T> {
  let result = await confirm();
  for (let i = 1; i < TRIES && result.status === 'pending'; i += 1) {
    await wait(EVERY_MS);
    result = await confirm();
  }
  return result;
}
