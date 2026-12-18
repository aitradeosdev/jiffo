import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import {
  accountExpired,
  dialUrl,
  methodFor,
  paidChange,
  paymentFor,
  paymentOutcome,
  paymentNeededOf,
  paymentPendingOf,
  type BankPayment,
} from './bank-pay';

const transfer: BankPayment = {
  reference: 'je-1',
  method: 'transfer',
  purpose: 'errand',
  amountKobo: 275_000,
  for: null,
  expiresAt: '2026-12-18T12:30:00.000Z',
  transfer: { accountNumber: '9900000001', accountName: 'Jiffo Checkout', bankName: 'Test Bank' },
  ussd: null,
};
const ussd: BankPayment = {
  ...transfer,
  reference: 'je-2',
  method: 'ussd',
  expiresAt: null,
  transfer: null,
  ussd: { code: '*737*000*1#', bankName: 'GTBank' },
};

describe('paying for errands from the bank', () => {
  it('knows a change that needs money paid first, and how much', () => {
    expect(paymentNeededOf(new ApiError(409, 'payment_needed', 'This needs ₦500 more.', { shortKobo: 50_000 }))).toBe(
      50_000,
    );
    expect(paymentNeededOf(new ApiError(409, 'payment_needed', 'This needs more.', {}))).toBeNull();
    expect(paymentNeededOf(new ApiError(409, 'card_declined', 'Declined'))).toBeNull();
    expect(paymentNeededOf(new Error('offline'))).toBeNull();
  });

  it('finds the payment a change waits on, and only one it can show', () => {
    const pending = (payment: unknown) => new ApiError(409, 'payment_pending', 'Transfer ₦2,750.', { payment });
    expect(paymentPendingOf(pending(transfer))).toEqual(transfer);
    expect(paymentPendingOf(pending(ussd))).toEqual(ussd);
    // Nothing to pay it with: not shown as if it could be paid.
    expect(paymentPendingOf(pending({ ...transfer, transfer: null }))).toBeNull();
    expect(paymentPendingOf(pending({ ...ussd, ussd: null }))).toBeNull();
    expect(paymentPendingOf(pending({ ...transfer, amountKobo: '275000' }))).toBeNull();
    expect(paymentPendingOf(pending(null))).toBeNull();
    expect(paymentPendingOf(new ApiError(409, 'payment_needed', 'More', { payment: transfer }))).toBeNull();
  });

  it('says what a payment is for', () => {
    expect(paymentFor(transfer)).toBe('your errand');
    expect(paymentFor({ purpose: 'errand', for: 'lock_item_amount' })).toBe('the item amount');
    expect(paymentFor({ purpose: 'errand', for: 'accept_offer' })).toBe('the new price');
    expect(paymentFor({ purpose: 'errand', for: 'raise_fee' })).toBe('your higher fee');
    expect(paymentFor({ purpose: 'tip', for: null })).toBe('your tip');
  });

  it('says what happens once the money is in', () => {
    expect(paymentOutcome(transfer)).toBe('Then your errand goes out to agents.');
    expect(paymentOutcome({ purpose: 'errand', for: 'lock_item_amount' })).toBe('Then the item amount is locked.');
    expect(paymentOutcome({ purpose: 'errand', for: 'accept_offer' })).toBe('Then the new price is accepted.');
    expect(paymentOutcome({ purpose: 'errand', for: 'raise_fee' })).toBe('Then your fee goes up.');
    expect(paymentOutcome({ purpose: 'tip', for: null })).toBe('Then your agent gets the tip.');
  });

  it('knows which changes are paid for', () => {
    expect(paidChange('lock_item_amount')).toBe('lock_item_amount');
    expect(paidChange('accept_offer')).toBe('accept_offer');
    expect(paidChange('raise_fee')).toBe('raise_fee');
    expect(paidChange('cancel')).toBeNull();
  });

  it('dials a USSD code as the phone reads it', () => {
    expect(dialUrl('*737*000*1#')).toBe('tel:*737*000*1%23');
    expect(dialUrl('*966*000*12#')).toBe('tel:*966*000*12%23');
  });

  it('knows when an account number has closed', () => {
    const at = Date.parse('2026-12-18T12:30:00.000Z');
    expect(accountExpired(transfer, at - 1)).toBe(false);
    expect(accountExpired(transfer, at)).toBe(true);
    // A code with no end stays open while it is shown.
    expect(accountExpired(ussd, at + 86_400_000)).toBe(false);
  });

  it('pays an errand waiting for payment the way it was sent', () => {
    expect(methodFor('card')).toBe('card');
    expect(methodFor('transfer')).toBe('transfer');
    expect(methodFor('ussd')).toBe('ussd');
    expect(methodFor('wallet')).toBe('transfer');
    expect(methodFor(undefined)).toBe('transfer');
  });
});
