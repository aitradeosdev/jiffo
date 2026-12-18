/**
 * Paying for errands with a saved card, as the app handles it: which card a new errand uses, a charge the bank
 * wants the customer to confirm, and a card turned down. Plain TypeScript, so it runs in tests without React
 * Native.
 */
import { ApiError } from '../api/client';
import type { SavedCard } from './cards';

/** A card charge waiting for the customer to confirm it on their bank's own page. */
export interface BankStep {
  reference: string;
  actionUrl: string;
}

/** How a charge the bank asked about went, once the customer is back. */
export type BankResult = { status: 'paid' } | { status: 'pending' } | { status: 'failed' };

/** The bank page a refusal asks the customer to visit, if it asks for one. Only a secure page is opened. */
export function bankStepOf(error: unknown): BankStep | null {
  if (!(error instanceof ApiError) || error.code !== 'payment_action_required') return null;
  const { reference, actionUrl } = error.details;
  if (typeof reference !== 'string' || typeof actionUrl !== 'string') return null;
  return actionUrl.startsWith('https://') ? { reference, actionUrl } : null;
}

/** The card an errand uses was turned down, or can't be used any more: the customer can pick another. */
export const cardDeclined = (error: unknown) =>
  error instanceof ApiError && ['card_declined', 'card_expired', 'card_not_found', 'no_card'].includes(error.code);

/** What to say when the customer is back from their bank and the payment hasn't gone through. */
export function bankStepText(status: 'pending' | 'failed') {
  return status === 'failed'
    ? "Your bank didn't confirm the payment. Try again, or use another card."
    : "We're still waiting to hear from your bank. If you confirmed it, try again in a minute.";
}

/** How long an unpaid errand waits before it closes, in words: "an hour", "2 hours", "90 minutes". */
export function waitText(minutes: number) {
  if (minutes === 60) return 'an hour';
  if (minutes % 60 === 0) return `${minutes / 60} hours`;
  return `${minutes} minutes`;
}

/** The cards an errand can be paid with: those that haven't expired, the default first. */
export const payableCards = (cards: SavedCard[]) =>
  cards.filter((c) => !c.expired).sort((a, b) => Number(b.isDefault) - Number(a.isDefault));

export type PayChoice =
  | { kind: 'card'; card: SavedCard }
  /** From the bank, paid before the errand goes out, and given back if no agent takes it. */
  | { kind: 'transfer' }
  | { kind: 'ussd' };

/**
 * How a new errand is paid: the card or bank way the customer picked, else their default card, else a bank
 * transfer, which needs nothing saved. A picked card that has since gone (removed, or expired) falls back the same
 * way. Without the cards (still loading, or not loaded), only a bank way the customer picked: null otherwise, so a
 * card that couldn't be loaded is never swapped for paying now without them choosing it.
 */
export function choosePay(cards: SavedCard[] | null, picked: string | null): PayChoice | null {
  if (picked === 'transfer' || picked === 'ussd') return { kind: picked };
  if (!cards) return null;
  const usable = payableCards(cards);
  const card = usable.find((c) => c.id === picked) ?? usable[0];
  return card ? { kind: 'card', card } : { kind: 'transfer' };
}

/** What a new errand is sent with, for the choice. */
export const paysWith = (choice: PayChoice) =>
  choice.kind === 'card' ? { payWith: 'card' as const, cardId: choice.card.id } : { payWith: choice.kind };
