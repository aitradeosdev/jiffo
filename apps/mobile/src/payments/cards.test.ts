import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import {
  addCardNote,
  brandName,
  cardCheckStarter,
  cardLabel,
  cardNote,
  checkOutcome,
  repeatsCheck,
  settleCheck,
  withCard,
  type CardCheck,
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

  it('asks for one checkout per tap of Add, and for the same one only after no answer', async () => {
    let made = 0;
    const start = cardCheckStarter(() => `key-${++made}`);
    const sent: string[] = [];
    const answer = (with_: CardCheck | Error) => async (requestId: string) => {
      sent.push(requestId);
      if (with_ instanceof Error) throw with_;
      return with_;
    };
    const check: CardCheck = { reference: 'jc-1', checkoutUrl: 'https://pay.example/jc-1', amountKobo: 5_000 };

    await expect(start(answer(check))).resolves.toEqual(check);
    await expect(start(answer(check))).resolves.toEqual(check);
    // No answer, or the page still opening: the next tap asks the same, and opens the same page.
    await expect(start(answer(new ApiError(0, 'network_error', 'Check your connection')))).rejects.toThrow();
    await expect(start(answer(new ApiError(409, 'card_check_in_progress', 'Still opening')))).rejects.toThrow();
    await expect(start(answer(check))).resolves.toEqual(check);
    // Any other answer was final for its key.
    await expect(start(answer(new ApiError(503, 'payments_unavailable', 'Not reachable')))).rejects.toThrow();
    await expect(start(answer(check))).resolves.toEqual(check);

    expect(sent).toEqual(['key-1', 'key-2', 'key-3', 'key-3', 'key-3', 'key-4', 'key-5']);
  });

  it('puts a card just saved where the list will have it, before the list loads again', () => {
    const older: SavedCard = { ...visa, id: 'c0', last4: '1111', isDefault: false };
    const master: SavedCard = { ...visa, id: 'c2', brand: 'mastercard', last4: '5555', isDefault: false };
    // As the API lists them: the default first, then the newest.
    expect(withCard([visa, older], master)).toEqual([visa, master, older]);
    // The same card saved again: replaced, not listed twice.
    expect(withCard([visa, master, older], { ...master, expYear: 2032 })).toEqual([
      visa,
      { ...master, expYear: 2032 },
      older,
    ]);
    // The first card, or one saved when none is the default, is the default.
    expect(withCard([], visa)).toEqual([visa]);
    expect(withCard([older], { ...master, isDefault: true })).toEqual([{ ...master, isDefault: true }, older]);
    // Only one default, whatever comes back.
    expect(withCard([visa], { ...master, isDefault: true })).toEqual([
      { ...master, isDefault: true },
      { ...visa, isDefault: false },
    ]);
  });

  it('says beside Add a card what the check costs, or that no more cards fit', () => {
    const rules = { checkKobo: 5_000, maxSaved: 5 };
    expect(addCardNote(rules, 0)).toBe('We check it with ₦50 and give it straight back');
    expect(addCardNote(rules, 4)).toBe('We check it with ₦50 and give it straight back');
    // Expired cards count too: they stay saved until removed.
    expect(addCardNote(rules, 5)).toBe('You can save up to 5 cards. Remove one in Account to add another');
    expect(addCardNote({ checkKobo: 10_000, maxSaved: 2 }, 1)).toBe('We check it with ₦100 and give it straight back');
    // Before the country's settings have loaded.
    expect(addCardNote(null, 3)).toBe('Pay with a debit card');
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
