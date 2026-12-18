import { describe, expect, it } from 'vitest';
import type { BankPayment } from '../payments/bank-pay';
import { customerNeeds, customerStage } from './stage';
import type { ErrandView } from './types';

const errand = (over: Partial<ErrandView>): ErrandView => ({
  id: 'e1',
  status: 'item_pending',
  version: 3,
  categoryKey: 'shopping',
  buy: true,
  urgent: false,
  description: 'Bread',
  feeKobo: 150_000,
  serviceFeeKobo: 15_000,
  pendingOfferKobo: null,
  itemAmountKobo: 500_000,
  itemsLocked: false,
  scheduledFor: null,
  stateCode: 'LA',
  stops: [],
  customer: null,
  agent: { id: 'a1', firstName: 'Tunde' },
  role: 'customer',
  allowedEvents: ['lock_item_amount'],
  createdAt: '2026-12-18T10:00:00.000Z',
  acceptedAt: null,
  startedAt: null,
  deliveredAt: null,
  completedAt: null,
  cancelledAt: null,
  ...over,
});

const transfer: BankPayment = {
  reference: 'je-1',
  method: 'transfer',
  purpose: 'errand',
  amountKobo: 500_000,
  for: 'lock_item_amount',
  expiresAt: '2026-12-18T12:30:00.000Z',
  transfer: { accountNumber: '9900112233', accountName: 'Jiffo / Ada', bankName: 'Wema Bank' },
  ussd: null,
};

describe('customerNeeds', () => {
  it('asks the customer to lock the item amount', () => {
    expect(customerNeeds(errand({}))?.title).toBe('Lock ₦5,000 for your items');
  });

  it('asks for the transfer while one for a change is waiting', () => {
    expect(customerNeeds(errand({ payment: transfer }))).toEqual({
      icon: 'bank',
      title: 'Pay ₦5,000 for the item amount',
      sub: 'The account number is in the chat',
    });
    const ussd: BankPayment = {
      ...transfer,
      method: 'ussd',
      expiresAt: null,
      transfer: null,
      ussd: { code: '*737*000*1#', bankName: 'GTBank' },
    };
    expect(customerNeeds(errand({ payment: { ...ussd, for: 'accept_offer' }, pendingOfferKobo: 200_000 }))).toEqual({
      icon: 'phone',
      title: 'Pay ₦5,000 for the new price',
      sub: 'The USSD code is in the chat',
    });
  });
});

describe('customerStage', () => {
  it('says where the money goes, for each way of paying', () => {
    expect(customerStage(errand({ payWith: 'card', status: 'cancelled' })).sub).toBe(
      'Anything charged goes back to your card',
    );
    expect(customerStage(errand({ payWith: 'card', status: 'requested' })).sub).toBe(
      'Nothing is charged until an agent accepts',
    );
    for (const payWith of ['transfer', 'ussd'] as const) {
      expect(customerStage(errand({ payWith, status: 'cancelled' })).sub).toBe(
        'Anything paid goes back to the account you paid from',
      );
      expect(customerStage(errand({ payWith, status: 'expired' })).sub).toBe(
        'Anything paid goes back to the account you paid from',
      );
      expect(customerStage(errand({ payWith, status: 'requested' })).sub).toBe('Paid. Given back if no agent takes it');
    }
  });

  it('asks for the payment that sends an errand paid from the bank, and again for a card that failed', () => {
    expect(customerStage(errand({ payWith: 'transfer', status: 'awaiting_payment' }))).toMatchObject({
      big: 'Pay to send it',
      sub: 'Agents see it once your payment is in',
    });
    expect(customerStage(errand({ payWith: 'card', status: 'awaiting_payment' }))).toMatchObject({
      big: 'Payment needed',
      sub: 'Pay to send it to agents again',
    });
  });
});
