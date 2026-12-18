import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import {
  brandName,
  cardLabel,
  cardNote,
  checkOutcome,
  repeatsCheck,
  settleCheck,
  type ConfirmResult,
  type SavedCard,
} from './cards';

const visa: SavedCard = {
  id: 'c1',
  brand: 'visa',
  last4: '4081',
  expMonth: 3,
  expYear: 2031,
  bank: 'Test Bank',
  isDefault: true,
  expired: false,
};

describe('saved cards', () => {
  it('names a card by its brand and last four digits', () => {
    expect(brandName('visa')).toBe('Visa');
    expect(brandName('mastercard')).toBe('Mastercard');
    expect(brandName('verve')).toBe('Verve');
    expect(brandName('american express')).toBe('American Express');
    expect(brandName('')).toBe('Card');
    expect(cardLabel(visa)).toBe('Visa •••• 4081');
  });

  it('says when a card runs out, and which is used first', () => {
    expect(cardNote(visa)).toBe('Expires 03/31 · Default');
    expect(cardNote({ ...visa, isDefault: false })).toBe('Expires 03/31');
    expect(cardNote({ ...visa, expired: true })).toBe('Expired 03/31. Add it again with its new date');
  });

  it('tells the customer how adding a card went', () => {
    const terms = { amountKobo: 5_000, maxCards: 5 };
    expect(checkOutcome({ status: 'saved', card: visa }, terms)).toEqual({
      tone: 'brandInk',
      text: 'Visa •••• 4081 saved. The ₦50 check is on its way back to you.',
    });
    expect(checkOutcome({ status: 'failed', reason: 'declined' }, terms).tone).toBe('danger');
    expect(checkOutcome({ status: 'failed', reason: 'declined' }, terms).text).toMatch(/declined/);
    expect(checkOutcome({ status: 'failed', reason: 'not_reusable' }, terms).text).toBe(
      "This card can't be saved for later payments, so nothing was saved. The ₦50 is on its way back to you. Try another card.",
    );
    expect(checkOutcome({ status: 'failed', reason: 'too_many_cards' }, terms).text).toBe(
      'You already have 5 cards saved. Remove one, then add this one again. The ₦50 is on its way back.',
    );
    expect(checkOutcome({ status: 'failed', reason: 'not_paid' }, terms).text).toMatch(/wasn't finished/);
    // A reason from a newer server still reads as something.
    expect(checkOutcome({ status: 'failed', reason: 'something_new' }, terms).text).toMatch(/couldn't be saved/);
    expect(checkOutcome({ status: 'pending' }, terms)).toEqual({
      tone: 'ink2',
      text: "We're waiting to hear from the payment page. If you paid, your card shows here in a minute.",
    });
  });

  it('says what the check cost and how many cards fit, as admin set them', () => {
    expect(checkOutcome({ status: 'saved', card: visa }, { amountKobo: 10_000, maxCards: 2 }).text).toBe(
      'Visa •••• 4081 saved. The ₦100 check is on its way back to you.',
    );
    expect(checkOutcome({ status: 'failed', reason: 'too_many_cards' }, { amountKobo: 10_000, maxCards: 2 }).text).toBe(
      'You already have 2 cards saved. Remove one, then add this one again. The ₦100 is on its way back.',
    );
    // Before the country's settings have loaded.
    expect(
      checkOutcome({ status: 'failed', reason: 'too_many_cards' }, { amountKobo: 5_000, maxCards: null }).text,
    ).toBe(
      'You already have as many cards saved as you can. Remove one, then add this one again. The ₦50 is on its way back.',
    );
  });

  it('asks for the same checkout again only when no answer came, or it is still opening', () => {
    expect(repeatsCheck(new ApiError(0, 'network_error', 'Check your connection and try again'))).toBe(true);
    expect(repeatsCheck(new ApiError(409, 'card_check_in_progress', 'Still opening the checkout'))).toBe(true);
    // Any other answer was final for that request: asking it again would only bring the same answer back.
    expect(repeatsCheck(new ApiError(503, 'payments_unavailable', 'Payments are not reachable'))).toBe(false);
    expect(repeatsCheck(new ApiError(500, 'error', 'Something went wrong'))).toBe(false);
    expect(repeatsCheck(new ApiError(429, 'too_many_card_checks', 'Too many cards tried today'))).toBe(false);
    expect(repeatsCheck(new Error('boom'))).toBe(false);
  });

  it('asks again a few times while the payment page is still finishing', async () => {
    const answers: ConfirmResult[] = [{ status: 'pending' }, { status: 'pending' }, { status: 'saved', card: visa }];
    let asked = 0;
    const waits: number[] = [];
    const result = await settleCheck(
      async () => answers[asked++]!,
      async (ms) => {
        waits.push(ms);
      },
    );
    expect(result).toEqual({ status: 'saved', card: visa });
    expect(asked).toBe(3);
    expect(waits).toEqual([2_000, 2_000]);

    let tries = 0;
    const still = await settleCheck(
      async () => {
        tries += 1;
        return { status: 'pending' };
      },
      async () => {},
    );
    expect(still).toEqual({ status: 'pending' });
    expect(tries).toBe(4);
  });
});
