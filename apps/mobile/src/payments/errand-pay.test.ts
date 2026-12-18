import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import type { SavedCard } from './cards';
import { bankStepOf, bankStepText, cardDeclined, choosePay, payableCards, paysWith, waitText } from './errand-pay';

const card = (id: string, extra: Partial<SavedCard> = {}): SavedCard => ({
  id,
  brand: 'visa',
  last4: id.slice(-4).padStart(4, '0'),
  expMonth: 3,
  expYear: 2031,
  bank: null,
  isDefault: false,
  expired: false,
  ...extra,
});

describe('paying for errands with a card', () => {
  it('finds the bank page a charge waits on, and only a secure one', () => {
    const asked = new ApiError(409, 'payment_action_required', 'Your bank wants you to confirm this payment.', {
      reference: 'je-1',
      actionUrl: 'https://bank.example/3ds/je-1',
    });
    expect(bankStepOf(asked)).toEqual({ reference: 'je-1', actionUrl: 'https://bank.example/3ds/je-1' });
    expect(
      bankStepOf(new ApiError(409, 'payment_action_required', '', { reference: 'je-1', actionUrl: 'http://x.test' })),
    ).toBeNull();
    expect(bankStepOf(new ApiError(409, 'payment_action_required', '', { reference: 'je-1' }))).toBeNull();
    expect(bankStepOf(new ApiError(409, 'card_declined', 'Declined'))).toBeNull();
    expect(bankStepOf(new Error('offline'))).toBeNull();
  });

  it('knows a declined card, for the customer to pick another', () => {
    expect(cardDeclined(new ApiError(409, 'card_declined', 'Declined'))).toBe(true);
    expect(cardDeclined(new ApiError(409, 'card_expired', 'Expired'))).toBe(true);
    expect(cardDeclined(new ApiError(409, 'insufficient_funds', 'Top up'))).toBe(false);
    expect(cardDeclined(null)).toBe(false);
  });

  it('says what happened when the bank step did not go through', () => {
    expect(bankStepText('failed')).toBe("Your bank didn't confirm the payment. Try again, or use another card.");
    expect(bankStepText('pending')).toBe(
      "We're still waiting to hear from your bank. If you confirmed it, try again in a minute.",
    );
  });

  it('offers the cards that still work, the default first', () => {
    const cards = [card('a'), card('b', { expired: true }), card('c', { isDefault: true })];
    expect(payableCards(cards).map((c) => c.id)).toEqual(['c', 'a']);
  });

  it('pays a new errand with the card picked, else the default card, else by bank transfer', () => {
    const cards = [card('a'), card('c', { isDefault: true })];
    expect(choosePay(null, null)).toBeNull();
    expect(choosePay(cards, null)).toEqual({ kind: 'card', card: cards[1] });
    expect(choosePay(cards, 'a')).toEqual({ kind: 'card', card: cards[0] });
    // A card picked and since removed or expired: the default again.
    expect(choosePay(cards, 'gone')).toEqual({ kind: 'card', card: cards[1] });
    // No card to pay with: a transfer, which needs nothing saved.
    expect(choosePay([card('x', { expired: true })], null)).toEqual({ kind: 'transfer' });
    expect(choosePay([], null)).toEqual({ kind: 'transfer' });
    // Customers have no wallet to pay from.
    expect(choosePay(cards, 'wallet')).toEqual({ kind: 'card', card: cards[1] });
    expect(choosePay([], 'wallet')).toEqual({ kind: 'transfer' });
  });

  it('pays a new errand from the bank when that is picked, with or without cards', () => {
    const cards = [card('c', { isDefault: true })];
    expect(choosePay(cards, 'transfer')).toEqual({ kind: 'transfer' });
    expect(choosePay(cards, 'ussd')).toEqual({ kind: 'ussd' });
    expect(choosePay([], 'transfer')).toEqual({ kind: 'transfer' });
    // Picked from the bank, it needs no card: chosen while the cards load, or if they can't be loaded.
    expect(choosePay(null, 'ussd')).toEqual({ kind: 'ussd' });
    expect(choosePay(null, 'transfer')).toEqual({ kind: 'transfer' });
    // Anything else waits for the cards: one that can't be loaded is never swapped for paying now unasked.
    expect(choosePay(null, 'a')).toBeNull();
  });

  it('says how long an unpaid errand waits in words', () => {
    expect(waitText(60)).toBe('an hour');
    expect(waitText(120)).toBe('2 hours');
    expect(waitText(90)).toBe('90 minutes');
    expect(waitText(30)).toBe('30 minutes');
  });

  it('sends what the choice pays with', () => {
    expect(paysWith({ kind: 'card', card: card('a') })).toEqual({ payWith: 'card', cardId: 'a' });
    expect(paysWith({ kind: 'transfer' })).toEqual({ payWith: 'transfer' });
    expect(paysWith({ kind: 'ussd' })).toEqual({ payWith: 'ussd' });
  });
});
