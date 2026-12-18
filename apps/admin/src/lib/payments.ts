import { cardName } from './format';

/** A payment a customer made, as admin lists them. */
export interface Payment {
  id: string;
  createdAt: string;
  completedAt: string | null;
  status: keyof typeof PAYMENT_STATUS;
  /** checkout: on the provider's page. card: a saved card. transfer and ussd: from the customer's bank. */
  method: 'checkout' | 'card' | 'transfer' | 'ussd';
  purpose: keyof typeof PAYMENT_PURPOSE;
  reference: string;
  errandId: string | null;
  amountKobo: number;
  paidKobo: number | null;
  feesKobo: number | null;
  /** Given back, or on its way back. */
  refundedKobo: number;
  failureReason: string | null;
  senderName: string | null;
  senderMismatch: boolean;
  card: { brand: string; last4: string } | null;
}

export const PAYMENT_STATUS = {
  pending: { label: 'Waiting', tone: 'neutral' },
  succeeded: { label: 'Paid', tone: 'brand' },
  failed: { label: 'Failed', tone: 'danger' },
} as const;

export const PAYMENT_PURPOSE = { errand: 'Errand', tip: 'Tip', card_check: 'Card check' } as const;

/** Why a payment didn't do what it was for, or why a card check saved no card. */
const REASON: Record<string, string> = {
  declined: 'Declined by the bank',
  not_paid: 'Never paid',
  needs_action: 'The bank wanted the customer to confirm, and nobody did',
  replaced: 'Replaced by another charge',
  not_reusable: 'Paid, but the card can’t be charged again, so it wasn’t saved',
  too_many_cards: 'Paid, but they already have the most cards allowed',
};

export const paymentReason = (reason: string) => REASON[reason] ?? reason;

/** How it was paid: a saved card, the provider's checkout page, or from the bank. */
export function paidHow(p: Pick<Payment, 'method' | 'card'>): string {
  if (p.method === 'card') return p.card ? `Saved card, ${cardName(p.card)}` : 'Saved card';
  if (p.method === 'checkout') return p.card ? `On the checkout page, ${cardName(p.card)}` : 'On the checkout page';
  return p.method === 'transfer' ? 'Bank transfer' : 'USSD code';
}
