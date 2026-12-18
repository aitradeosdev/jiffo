import { z } from 'zod';
import { PAY_WITH } from '@jiffo/shared';

const Kobo = z.number().int().positive().max(100_000_000_000);
const StorageKey = z.string().min(1).max(300);

/** The most a stop's name (its label) and address take, and the least an address does. */
export const STOP_LABEL_MAX = 60;
export const STOP_ADDRESS_MIN = 3;
export const STOP_ADDRESS_MAX = 300;

const Stop = z.object({
  kind: z.enum(['pickup', 'stop', 'dropoff']),
  label: z.string().trim().max(STOP_LABEL_MAX).optional(),
  address: z.string().trim().min(STOP_ADDRESS_MIN).max(STOP_ADDRESS_MAX),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const CreateErrandBody = z
  .object({
    categoryKey: z.string().min(1).max(40),
    /** Sent by older apps, and ignored: the server works out the state from where the pickup is. */
    stateCode: z.string().min(1).max(10).optional(),
    description: z.string().trim().min(3).max(1000),
    /** Leave out to use the category's default. */
    buy: z.boolean().optional(),
    urgent: z.boolean().default(false),
    scheduledFor: z.coerce.date().optional(),
    feeKobo: Kobo,
    stops: z.array(Stop).min(2).max(10),
    /**
     * From the wallet; with a saved card, charged when an agent accepts; or from the bank (transfer, ussd), paid
     * before it goes out to agents.
     */
    payWith: z.enum(PAY_WITH).default('wallet'),
    /** The saved card to pay with; leave out for the default card. */
    cardId: z.string().uuid().optional(),
  })
  .superRefine((b, ctx) => {
    if (b.cardId && b.payWith !== 'card') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cardId'], message: 'A card is only for paying by card' });
    }
    const kinds = b.stops.map((s) => s.kind);
    const middleOk = kinds.slice(1, -1).every((k) => k === 'stop');
    if (kinds[0] !== 'pickup' || kinds[kinds.length - 1] !== 'dropoff' || !middleOk) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['stops'],
        message: 'Start with one pickup, end with one drop-off, and put any extra stops in between',
      });
    }
    if (b.urgent && b.scheduledFor) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scheduledFor'],
        message: 'An urgent errand cannot be scheduled',
      });
    }
  });
export type CreateErrandInput = z.infer<typeof CreateErrandBody>;

/** What each event needs from the caller. Events not listed take no data. */
export const EVENT_DATA = {
  cancel: z.object({ reason: z.string().trim().max(300).optional() }),
  send_offer: z.object({ amountKobo: Kobo }),
  raise_fee: z.object({ amountKobo: Kobo }),
  send_item_amount: z.object({ amountKobo: Kobo, photos: z.array(StorageKey).min(1).max(6) }),
  confirm_pin: z.object({ pin: z.string().regex(/^\d{4}$/, 'The PIN is 4 digits') }),
  send_dropoff_photo: z.object({ photo: StorageKey, note: z.string().trim().max(300).optional() }),
  report_unreachable: z.object({ note: z.string().trim().max(300).optional() }),
  open_dispute: z.object({ reason: z.string().trim().min(3).max(500) }),
} as const;

/** A USSD bank, by the payments provider's code for it (GET /payment-methods/ussd-banks). */
const UssdBank = z.string().trim().min(1).max(20);

/**
 * How the customer pays for something an errand needs: a saved card, charged at once; or from their bank, by a
 * transfer to a one-time account number or a USSD code dialled from `bank`, made once the money is in.
 */
export const PayWithBody = z.discriminatedUnion('method', [
  z.object({ method: z.literal('card'), cardId: z.string().uuid() }),
  z.object({ method: z.literal('transfer') }),
  z.object({ method: z.literal('ussd'), bank: UssdBank }),
]);

/**
 * Pays for an errand waiting for payment: by card (the card named, or the one it has, or the customer's default),
 * or from the bank. Without a method, a card named means by card and a bank by USSD; with neither, the way the
 * errand was sent to be paid.
 */
export const PayErrandBody = z
  .object({
    method: z.enum(['card', 'transfer', 'ussd']).optional(),
    cardId: z.string().uuid().optional(),
    bank: UssdBank.optional(),
  })
  .superRefine((b, ctx) => {
    if (b.cardId && b.bank) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bank'], message: 'Pay by card or from a bank, not both' });
    }
    if (b.cardId && b.method && b.method !== 'card') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cardId'], message: 'A card is only for paying by card' });
    }
    if (b.method === 'ussd' && !b.bank) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bank'], message: 'Choose the bank you are paying from' });
    }
    if (b.bank && b.method && b.method !== 'ussd') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bank'], message: 'A bank is only for paying by USSD' });
    }
  });

/** Another of the customer's cards for an errand paid by card, from now on. */
export const UseCardBody = z.object({ cardId: z.string().uuid() });

/** The app back from the customer's bank, for a card payment it asked them to confirm. */
export const ConfirmPaymentBody = z.object({ reference: z.string().min(1).max(100) });

export const ErrandEventBody = z.object({
  event: z.string().min(1).max(40),
  /** The errand version the app was showing. If the errand changed since, the event is refused. */
  version: z.number().int().nonnegative().optional(),
  data: z.record(z.string(), z.unknown()).default(() => ({})),
  /** How to pay, if the change needs money the customer hasn't paid: asked for with payment_needed. */
  pay: PayWithBody.optional(),
});
export type ErrandEventInput = z.infer<typeof ErrandEventBody>;

export const QuoteBody = z.object({
  stops: z
    .array(z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }))
    .min(2)
    .max(10),
});

export const BoardQuery = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  radiusKm: z.coerce.number().positive().max(50).default(10),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const ListQuery = z.object({
  before: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
