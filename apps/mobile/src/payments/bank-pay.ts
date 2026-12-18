/**
 * Paying for errands from the bank, as the app handles it: a transfer to a one-time account number, or a USSD code
 * dialled on the phone. The errand goes ahead once the money is in. Plain TypeScript, so it runs in tests without
 * React Native.
 */
import type { PayWith } from '@jiffo/shared';
import { ApiError } from '../api/client';

/** The changes the customer can pay for from the bank, made once the money is in. */
export type PaidChange = 'lock_item_amount' | 'accept_offer' | 'raise_fee';
const PAID_CHANGES: readonly PaidChange[] = ['lock_item_amount', 'accept_offer', 'raise_fee'];

/** The change an errand event is, when it is one the customer may have to pay for. */
export const paidChange = (event: string): PaidChange | null => PAID_CHANGES.find((e) => e === event) ?? null;

/** A payment from the customer's bank the errand waits for: how much, what for, and how to pay it. */
export interface BankPayment {
  reference: string;
  method: 'transfer' | 'ussd';
  purpose: 'errand' | 'tip';
  amountKobo: number;
  /** The change it pays for, made once the money is in; null for the errand itself or a tip. */
  for: PaidChange | null;
  /** When a transfer's account number closes; null for a USSD code. */
  expiresAt: string | null;
  transfer: { accountNumber: string; accountName: string; bankName: string } | null;
  ussd: { code: string; bankName: string } | null;
}

/** How the customer pays for something an errand needs: a saved card, charged at once, or from their bank. */
export type PayHow = { method: 'card'; cardId: string } | { method: 'transfer' } | { method: 'ussd'; bank: string };

/** A bank the customer can pay from by USSD, by its code. */
export interface UssdBank {
  code: string;
  name: string;
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

/** A payment as the API sends it, with what it takes to pay it. */
function bankPayment(v: unknown): BankPayment | null {
  if (!isObject(v) || !isText(v.reference) || typeof v.amountKobo !== 'number') return null;
  if (v.method === 'transfer') {
    const t = v.transfer;
    if (!isObject(t) || !isText(t.accountNumber) || !isText(t.bankName)) return null;
  } else if (v.method === 'ussd') {
    const u = v.ussd;
    if (!isObject(u) || !isText(u.code) || !isText(u.bankName)) return null;
  } else {
    return null;
  }
  return v as unknown as BankPayment;
}

/** How much more a change needs, when it was refused for money the customer hasn't paid. */
export function paymentNeededOf(error: unknown): number | null {
  if (!(error instanceof ApiError) || error.code !== 'payment_needed') return null;
  const short = error.details.shortKobo;
  return typeof short === 'number' && short > 0 ? short : null;
}

/** The payment from the bank a change waits on: asked for, and to be paid as it says. */
export function paymentPendingOf(error: unknown): BankPayment | null {
  if (!(error instanceof ApiError) || error.code !== 'payment_pending') return null;
  return bankPayment(error.details.payment);
}

/** What a payment is for, in words: "Transfer ₦500 for the item amount". */
export function paymentFor(p: Pick<BankPayment, 'purpose' | 'for'>) {
  if (p.purpose === 'tip') return 'your tip';
  switch (p.for) {
    case 'lock_item_amount':
      return 'the item amount';
    case 'accept_offer':
      return 'the new price';
    case 'raise_fee':
      return 'your higher fee';
    default:
      return 'your errand';
  }
}

/** What happens once a payment's money is in, in a sentence. */
export function paymentOutcome(p: Pick<BankPayment, 'purpose' | 'for'>) {
  if (p.purpose === 'tip') return 'Then your agent gets the tip.';
  switch (p.for) {
    case 'lock_item_amount':
      return 'Then the item amount is locked.';
    case 'accept_offer':
      return 'Then the new price is accepted.';
    case 'raise_fee':
      return 'Then your fee goes up.';
    default:
      return 'Then your errand goes out to agents.';
  }
}

/** A USSD code as a link the phone app dials: its # written so the link keeps it. */
export const dialUrl = (code: string) => `tel:${code.replace(/#/g, '%23')}`;

/** Whether a transfer's account number has closed by `now`. A USSD code has no end of its own. */
export const accountExpired = (p: Pick<BankPayment, 'expiresAt'>, now: number) =>
  p.expiresAt !== null && Date.parse(p.expiresAt) <= now;

/** How an errand waiting for payment is paid unless the customer picks another way: the way it was sent. */
export function methodFor(payWith: PayWith | undefined): PayHow['method'] {
  if (payWith === 'card' || payWith === 'ussd') return payWith;
  return 'transfer';
}
