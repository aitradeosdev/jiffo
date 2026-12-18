import { providerFetch } from './provider-fetch';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { unavailable } from '../common/errors';

export interface TransferDeposit {
  accountNumber: string;
  accountName: string;
  bankName: string;
  expiresAt: Date;
}

/**
 * A card paid with, as the provider describes it once a payment is verified, when the card can be charged
 * again. The token is what charges it (Paystack's authorization code, Flutterwave's card token): a secret.
 */
export interface CardDetails {
  token: string;
  /** The same card's mark across payments (Paystack's signature), so one card is saved once. */
  fingerprint: string;
  /** Lower case: visa, mastercard, verve and so on. */
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  bank: string | null;
}

export interface PaymentStatus {
  status: 'success' | 'pending' | 'failed';
  /** What actually arrived. Only this is credited. */
  amountKobo: number;
  feesKobo: number;
  currency: string;
  senderName: string | null;
  senderBank: string | null;
  /** The provider's own id for the payment, which some providers' refunds need (Flutterwave's). */
  providerId: string | null;
  /** The card paid with, when it can be charged again; null for any other way of paying. */
  card: CardDetails | null;
}

/**
 * A saved card charged again, with nobody on the provider's page: taken, refused, or not finished. A bank can
 * ask the customer to confirm a charge (3-D Secure, a code): then it waits, at `actionUrl`, until they do.
 */
export interface CardCharge {
  status: 'success' | 'failed' | 'pending';
  /** Where the customer confirms the charge with their bank, when it asks. */
  actionUrl: string | null;
  /** The provider's word for a refusal. */
  reason: string | null;
}

/** A refund at the provider: on its way, back with the customer, or refused. */
export type RefundStatus = 'pending' | 'processed' | 'failed';

/** One refund the provider holds for a payment. */
export interface ProviderRefund {
  refundId: string;
  amountKobo: number;
  status: RefundStatus;
}

export type TransferStatus = 'pending' | 'success' | 'failed';

/** A provider asking whether to go ahead with a transfer (Paystack's transfer approval URL). */
export interface TransferApprovalRequest {
  reference: string;
  amountKobo: number;
  recipientCode: string | null;
}

export interface TransferResult {
  status: TransferStatus;
  transferCode: string | null;
  reason?: string;
  /** The provider's own fee for the transfer, taken from its balance on top of the amount. */
  feeKobo?: number;
}

/** A verified webhook, reduced to what the core needs. The core always re-checks with the provider. */
export type PaymentWebhook =
  | { kind: 'charge'; eventKey: string; reference: string; raw: Record<string, unknown> }
  /** News of a refund, under the reference of the payment it gives back. */
  | { kind: 'refund'; eventKey: string; reference: string; raw: Record<string, unknown> }
  | { kind: 'transfer'; eventKey: string; reference: string; raw: Record<string, unknown> }
  | { kind: 'ignored'; eventKey: string; event: string; raw: Record<string, unknown> };

export interface Bank {
  code: string;
  name: string;
}

/**
 * Customers' payments by card, transfer and USSD, refunds, payouts and account-name checks. Paystack in Nigeria;
 * another country's provider is another implementation. The ledger is never in here: it is part of the core.
 */
export interface PaymentsAdapter {
  readonly name: string;
  /** A one-time account number the customer transfers the exact amount to. */
  createTransferDeposit(input: {
    reference: string;
    amountKobo: number;
    email: string;
    expiresAt: Date;
  }): Promise<TransferDeposit>;
  verifyPayment(reference: string): Promise<PaymentStatus>;
  /**
   * A card payment on the provider's own page, which goes to `callbackUrl` once the customer is done. The
   * card paid with comes back in verifyPayment, to save.
   */
  startCardPayment(input: {
    reference: string;
    amountKobo: number;
    email: string;
    callbackUrl: string;
  }): Promise<{ checkoutUrl: string }>;
  /**
   * Charges a saved card by its token, under our reference, which verifyPayment then knows it by. A refusal is
   * answered as failed; an error (the provider unreachable, a fault there, the reference already there) is
   * thrown, as the charge may or may not have been taken: it is looked up by its reference later.
   */
  chargeCard(input: { reference: string; amountKobo: number; token: string; email: string }): Promise<CardCharge>;
  /** The banks whose customers can pay by dialling a code on their phone (USSD), by the provider's code for each. */
  ussdBanks(): Promise<Bank[]>;
  /**
   * A code the customer dials to pay from their account at `bank` (one of ussdBanks), under our reference:
   * verifyPayment knows it by that, and news of it comes as for any other payment. Throws when the provider gives
   * no code, as nothing could then be paid.
   */
  startUssdPayment(input: {
    reference: string;
    amountKobo: number;
    email: string;
    bank: string;
  }): Promise<{ code: string }>;
  /** Gives back all or part of a payment, to wherever it came from. `providerId` from verifyPayment. */
  refund(input: {
    reference: string;
    providerId: string | null;
    amountKobo: number;
  }): Promise<{ refundId: string; status: RefundStatus }>;
  /**
   * `needsAccount`: the provider can't tell where the money came from (a bank transfer, say) and holds the refund
   * until someone gives it the customer's bank account, in its dashboard.
   */
  verifyRefund(refundId: string): Promise<{ status: RefundStatus; reason?: string; needsAccount?: boolean }>;
  /**
   * The refunds the provider holds for a payment. Refunds carry no reference of ours, so asking again after a
   * lost answer could give the money back twice: the refund is looked for here first.
   */
  listRefunds(input: { reference: string; providerId: string | null }): Promise<ProviderRefund[]>;
  /** A saved card removed by its customer: the provider stops it being charged again, where it can. */
  forgetCard(token: string): Promise<void>;
  listBanks(): Promise<Bank[]>;
  /** The name the bank holds for the account, for the own-name check. */
  /**
   * `expectedName` is whose the account should be. Real providers ignore it; the fake uses it in
   * development to name accounts it doesn't know.
   */
  resolveAccount(bankCode: string, accountNumber: string, expectedName?: string): Promise<{ accountName: string }>;
  createRecipient(input: { name: string; bankCode: string; accountNumber: string }): Promise<{ recipientCode: string }>;
  /** The bank details come along for providers that pay straight to them (Flutterwave). */
  transfer(input: {
    reference: string;
    amountKobo: number;
    recipientCode: string;
    bankCode: string;
    accountNumber: string;
    reason: string;
  }): Promise<TransferResult>;
  /**
   * A transfer's status. `transferCode` is the provider's own id from transfer(), when known, for providers
   * that look transfers up by it; without it, by our reference.
   */
  verifyTransfer(
    reference: string,
    transferCode?: string | null,
  ): Promise<{ status: TransferStatus; reason?: string; feeKobo?: number }>;
  /** Cash the provider holds for us, for the daily reconciliation. */
  balance(currency: string): Promise<number>;
  /** Checks the signature and returns the event, or null when the signature is wrong. */
  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): PaymentWebhook | null;
  /**
   * Providers that ask before each transfer (Paystack's transfer approval URL): the request, read only once
   * its signature checks out, else null.
   */
  parseTransferApproval?(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): TransferApprovalRequest | null;
}

export const PAYMENTS = Symbol('PAYMENTS');

/** How long a payments provider may take to answer before the request counts as not reaching it. */
const PAYMENTS_TIMEOUT_MS = 20_000;

/**
 * A request to a payments provider and its JSON answer. No answer at all (network, timeout) is said as
 * payments being unreachable; reading the answer is left to the provider's adapter.
 */
async function paymentsRequest<T>(fetchImpl: typeof fetch, url: string, init: RequestInit) {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(PAYMENTS_TIMEOUT_MS) });
  } catch {
    throw unavailable('payments_unavailable', 'Payments are not reachable right now. Try again shortly.');
  }
  return { res, json: (await res.json().catch(() => null)) as T | null };
}

/** Provider answers that mean "not now" rather than "no": asked again later. */
export const NOT_NOW: ReadonlySet<number> = new Set([401, 403, 408, 425, 429]);

/**
 * A charge the provider turned down: a 4xx answer that isn't "not now". One naming the reference as already
 * there is no refusal: an earlier try under it may have been taken.
 */
const chargeRefused = (error: unknown) =>
  error instanceof PaymentsProviderError &&
  error.status >= 400 &&
  error.status < 500 &&
  !NOT_NOW.has(error.status) &&
  !/duplicate|already exist/i.test(error.message);

/** A webhook's key for recognising a repeat: the provider's id, or, without one, the body itself. */
const eventKeyOf = (event: string | undefined, id: unknown, rawBody: Buffer) =>
  `${event ?? 'unknown'}:${id ? String(id) : createHash('sha256').update(rawBody).digest('hex')}`;

const header = (headers: Record<string, string | string[] | undefined>, name: string) => {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
};

const signatureMatches = (secret: string, rawBody: Buffer, signature: string | undefined) => {
  if (!signature) return false;
  const expected = Buffer.from(createHmac('sha512', secret).update(rawBody).digest('hex'));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
};

/** Paystack's event names mapped to the two things the core cares about. */
function classify(body: { event?: string; data?: Record<string, unknown> }, rawBody: Buffer): PaymentWebhook {
  const data = body.data ?? {};
  const reference = String(data.reference ?? '');
  const eventKey = eventKeyOf(body.event, data.id ?? reference, rawBody);
  const raw = body as Record<string, unknown>;
  // Any charge, including one into a customer's own account number from when those were given: a reference no
  // payment here has is kept for a person once the provider confirms it was paid (WebhooksController).
  if (body.event === 'charge.success' && reference) return { kind: 'charge', eventKey, reference, raw };
  if (body.event?.startsWith('transfer.') && reference) return { kind: 'transfer', eventKey, reference, raw };
  if (body.event?.startsWith('refund.')) {
    // The payment refunded, which is what Jiffo knows a refund by; the refund's own id keys the event.
    const transaction = data.transaction as { reference?: unknown } | undefined;
    const paid = data.transaction_reference ?? transaction?.reference;
    if (paid) {
      const key = eventKeyOf(body.event, data.id ?? data.refund_reference ?? paid, rawBody);
      return { kind: 'refund', eventKey: key, reference: String(paid), raw };
    }
  }
  return { kind: 'ignored', eventKey, event: body.event ?? 'unknown', raw };
}

/**
 * `otp` (transfer OTP is on in the dashboard) stays pending: the transfer can still be finalised by hand, so
 * the agent isn't paid back; PayoutsService raises an alert for a person to finish or cancel it.
 */
const TRANSFER_FAILED = new Set(['failed', 'reversed', 'abandoned', 'blocked', 'rejected']);

/**
 * Paystack's transfer approval request, signed like its webhooks. Unverified against Paystack's docs (they
 * couldn't be reached): the recipient is read from `recipient_code` or `recipient.recipient_code`, and may be
 * missing; the reference and amount are what must match.
 */
function approvalOf(secret: string, rawBody: Buffer, headers: Record<string, string | string[] | undefined>) {
  if (!signatureMatches(secret, rawBody, header(headers, 'x-paystack-signature'))) return null;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
  const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
  const recipient = data.recipient as { recipient_code?: unknown } | string | undefined;
  const code = data.recipient_code ?? (typeof recipient === 'object' ? recipient?.recipient_code : recipient);
  return {
    reference: String(data.reference ?? ''),
    amountKobo: Number(data.amount),
    recipientCode: typeof code === 'string' ? code : null,
  };
}
const mapTransfer = (status: string): TransferStatus =>
  status === 'success' ? 'success' : TRANSFER_FAILED.has(status) ? 'failed' : 'pending';

/** What Paystack says about how a payment was made: a card's details, or a transfer's sender. */
interface PaystackAuthorization {
  authorization_code?: string;
  last4?: string;
  exp_month?: string | number;
  exp_year?: string | number;
  channel?: string;
  card_type?: string;
  brand?: string;
  bank?: string | null;
  reusable?: boolean;
  signature?: string;
  sender_name?: string | null;
  sender_bank?: string | null;
}

/** The card a payment was made with, when Paystack says it can be charged again. */
function paystackCard(a: PaystackAuthorization | null | undefined): CardDetails | null {
  if (!a || a.channel !== 'card' || a.reusable !== true || !a.authorization_code || !a.last4) return null;
  const expMonth = Number(a.exp_month);
  const expYear = Number(a.exp_year);
  if (!Number.isInteger(expMonth) || !Number.isInteger(expYear)) return null;
  return {
    token: a.authorization_code,
    // Paystack's mark for the card itself; without one, the code stands in, so the card is still saved once.
    fingerprint: a.signature || a.authorization_code,
    brand: (a.brand || a.card_type || 'card').trim().toLowerCase(),
    last4: a.last4,
    expMonth,
    expYear,
    bank: a.bank?.trim() || null,
  };
}

/**
 * Paystack's USSD banks in Nigeria, by the code its charge takes. Only GTBank's *737# is in its API reference now;
 * its older pages also named UBA (919), Sterling (822) and Zenith (966), to add once Paystack confirms them.
 */
const PAYSTACK_USSD: Bank[] = [{ code: '737', name: 'GTBank' }];

/** Pending and processing are both on their way; so is anything new Paystack says (needs-attention, say). */
const paystackRefund = (status: string): RefundStatus =>
  status === 'processed' ? 'processed' : status === 'failed' ? 'failed' : 'pending';

interface PaystackRefundItem {
  id: number | string;
  amount: number;
  status: string;
  /** Paystack's id for the payment refunded, or the payment itself. */
  transaction?: number | string | { id?: number | string; reference?: string } | null;
}

/** Whether a listed refund gives back this payment, so another payment's refund is never taken for its own. */
function refundsPayment(
  transaction: PaystackRefundItem['transaction'],
  payment: { reference: string; providerId: string | null },
) {
  if (transaction === null || transaction === undefined) return false;
  if (typeof transaction === 'object') {
    return (
      transaction.reference === payment.reference ||
      (!!payment.providerId && String(transaction.id) === payment.providerId)
    );
  }
  // Without the payment's own id to compare, the list asked for by its reference is taken as it is.
  return !payment.providerId || String(transaction) === payment.providerId;
}

interface PaystackEnvelope<T> {
  status: boolean;
  message: string;
  data: T;
  meta?: { next?: string | null };
}

/** Paystack: charges and Pay with Transfer for payments, Transfers for payouts, Resolve Account for name checks. */
export class PaystackPaymentsAdapter implements PaymentsAdapter {
  readonly name = 'paystack';

  constructor(
    private readonly secretKey: string,
    private readonly baseUrl = 'https://api.paystack.co',
    private readonly fetchImpl: typeof fetch = providerFetch,
  ) {}

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    return (await this.callWithMeta<T>(method, path, body)).data;
  }

  private async callWithMeta<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<PaystackEnvelope<T>> {
    const { res, json } = await paymentsRequest<PaystackEnvelope<T>>(this.fetchImpl, `${this.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.secretKey}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok || !json?.status)
      throw new PaystackError(res.status, json?.message ?? `Paystack answered ${res.status}`);
    return json;
  }

  async createTransferDeposit(input: { reference: string; amountKobo: number; email: string; expiresAt: Date }) {
    const data = await this.call<{
      account_number: string;
      account_name: string;
      bank: { name: string };
      account_expires_at?: string;
    }>('POST', '/charge', {
      email: input.email,
      amount: input.amountKobo,
      reference: input.reference,
      bank_transfer: { account_expires_at: input.expiresAt.toISOString() },
    });
    return {
      accountNumber: data.account_number,
      accountName: data.account_name,
      bankName: data.bank.name,
      expiresAt: data.account_expires_at ? new Date(data.account_expires_at) : input.expiresAt,
    };
  }

  async ussdBanks() {
    return PAYSTACK_USSD;
  }

  /** Charge with USSD: the code comes back at once, and the payment once the customer has dialled it. */
  async startUssdPayment(input: { reference: string; amountKobo: number; email: string; bank: string }) {
    const data = await this.call<{ ussd_code?: string | null } | null>('POST', '/charge', {
      email: input.email,
      amount: input.amountKobo,
      reference: input.reference,
      ussd: { type: input.bank },
    });
    if (!data?.ussd_code) throw new PaystackError(502, 'Paystack gave no USSD code to dial');
    return { code: data.ussd_code };
  }

  async verifyPayment(reference: string): Promise<PaymentStatus> {
    let data: {
      id?: number | string;
      status: string;
      amount: number;
      fees: number | null;
      currency: string;
      authorization?: PaystackAuthorization | null;
    };
    try {
      data = await this.call('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
    } catch (error) {
      // No payment under this reference, such as a charge whose request never reached Paystack. It may answer
      // 400 rather than 404: told apart from other refusals as a 404 either way.
      if (error instanceof PaystackError && error.status < 500 && /reference not found/i.test(error.message)) {
        throw new PaystackError(404, error.message);
      }
      throw error;
    }
    // Abandoned is Paystack's word for a checkout nobody has paid yet, which can still be paid: pending.
    const status =
      data.status === 'success' ? 'success' : ['failed', 'reversed'].includes(data.status) ? 'failed' : 'pending';
    return {
      status,
      amountKobo: data.amount,
      feesKobo: data.fees ?? 0,
      currency: data.currency,
      senderName: data.authorization?.sender_name ?? null,
      senderBank: data.authorization?.sender_bank ?? null,
      providerId: data.id === undefined || data.id === null ? null : String(data.id),
      card: paystackCard(data.authorization),
    };
  }

  async startCardPayment(input: { reference: string; amountKobo: number; email: string; callbackUrl: string }) {
    const data = await this.call<{ authorization_url: string }>('POST', '/transaction/initialize', {
      email: input.email,
      amount: input.amountKobo,
      reference: input.reference,
      callback_url: input.callbackUrl,
      channels: ['card'],
    });
    return { checkoutUrl: data.authorization_url };
  }

  /**
   * Charge Authorization. A bank that wants the customer to confirm pauses it, with the page to do that on;
   * a declined card comes back as failed, with Paystack's word for why.
   */
  async chargeCard(input: { reference: string; amountKobo: number; token: string; email: string }) {
    let data: { status?: string; gateway_response?: string | null; paused?: boolean; authorization_url?: string };
    try {
      data = await this.call('POST', '/transaction/charge_authorization', {
        email: input.email,
        amount: input.amountKobo,
        authorization_code: input.token,
        reference: input.reference,
      });
    } catch (error) {
      if (chargeRefused(error)) return { status: 'failed' as const, actionUrl: null, reason: (error as Error).message };
      throw error;
    }
    if (data.paused && data.authorization_url) {
      return { status: 'pending' as const, actionUrl: data.authorization_url, reason: null };
    }
    if (data.status === 'success') return { status: 'success' as const, actionUrl: null, reason: null };
    if (['failed', 'reversed', 'abandoned'].includes(data.status ?? '')) {
      return { status: 'failed' as const, actionUrl: null, reason: data.gateway_response || data.status! };
    }
    return { status: 'pending' as const, actionUrl: null, reason: null };
  }

  /** Paystack refunds by our reference; it doesn't need its own id for the payment. */
  async refund(input: { reference: string; providerId?: string | null; amountKobo: number }) {
    const data = await this.call<{ id: number | string; status: string }>('POST', '/refund', {
      transaction: input.reference,
      amount: input.amountKobo,
    });
    return { refundId: String(data.id), status: paystackRefund(data.status) };
  }

  async verifyRefund(refundId: string) {
    const data = await this.call<{ status: string }>('GET', `/refund/${encodeURIComponent(refundId)}`);
    return {
      status: paystackRefund(data.status),
      reason: data.status,
      ...(data.status === 'needs-attention' ? { needsAccount: true } : {}),
    };
  }

  /** Listed by the payment's reference; each refund names the payment it gives back, which is checked too. */
  async listRefunds(input: { reference: string; providerId: string | null }) {
    const data = await this.call<PaystackRefundItem[]>(
      'GET',
      `/refund?reference=${encodeURIComponent(input.reference)}&perPage=100`,
    );
    return (data ?? [])
      .filter((r) => refundsPayment(r.transaction, input))
      .map((r) => ({ refundId: String(r.id), amountKobo: Number(r.amount), status: paystackRefund(r.status) }));
  }

  async forgetCard(token: string) {
    await this.call('POST', '/customer/deactivate_authorization', { authorization_code: token });
  }

  async listBanks() {
    const banks: Bank[] = [];
    let next: string | null | undefined;
    do {
      const page = await this.callWithMeta<Array<{ code: string; name: string; active: boolean }>>(
        'GET',
        `/bank?country=nigeria&currency=NGN&perPage=100&use_cursor=true${next ? `&next=${encodeURIComponent(next)}` : ''}`,
      );
      banks.push(...page.data.filter((b) => b.active).map((b) => ({ code: b.code, name: b.name })));
      next = page.meta?.next;
    } while (next);
    return banks;
  }

  async resolveAccount(bankCode: string, accountNumber: string) {
    const data = await this.call<{ account_name: string }>(
      'GET',
      `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
    );
    return { accountName: data.account_name };
  }

  async createRecipient(input: { name: string; bankCode: string; accountNumber: string }) {
    const data = await this.call<{ recipient_code: string }>('POST', '/transferrecipient', {
      type: 'nuban',
      name: input.name,
      account_number: input.accountNumber,
      bank_code: input.bankCode,
      currency: 'NGN',
    });
    return { recipientCode: data.recipient_code };
  }

  async transfer(input: { reference: string; amountKobo: number; recipientCode: string; reason: string }) {
    const data = await this.call<{ status: string; transfer_code?: string; fee_charged?: number }>(
      'POST',
      '/transfer',
      {
        source: 'balance',
        amount: input.amountKobo,
        recipient: input.recipientCode,
        reference: input.reference,
        reason: input.reason,
      },
    );
    return {
      status: mapTransfer(data.status),
      transferCode: data.transfer_code ?? null,
      reason: data.status,
      feeKobo: data.fee_charged,
    };
  }

  async verifyTransfer(reference: string) {
    const data = await this.call<{ status: string; fee_charged?: number }>(
      'GET',
      `/transfer/verify/${encodeURIComponent(reference)}`,
    );
    return { status: mapTransfer(data.status), reason: data.status, feeKobo: data.fee_charged };
  }

  async balance(currency: string) {
    const data = await this.call<Array<{ currency: string; balance: number }>>('GET', '/balance');
    return data.find((b) => b.currency === currency)?.balance ?? 0;
  }

  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>) {
    if (!signatureMatches(this.secretKey, rawBody, header(headers, 'x-paystack-signature'))) return null;
    return classify(JSON.parse(rawBody.toString('utf8')), rawBody);
  }

  parseTransferApproval(rawBody: Buffer, headers: Record<string, string | string[] | undefined>) {
    return approvalOf(this.secretKey, rawBody, headers);
  }
}

/** A payments provider refused or failed a request, with the HTTP status it answered. */
export class PaymentsProviderError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'PaymentsProviderError';
  }
}

export class PaystackError extends PaymentsProviderError {
  constructor(status: number, message: string) {
    super(status, message);
    this.name = 'PaystackError';
  }
}

/**
 * Development and tests: behaves like Paystack without moving money. Webhooks are signed with
 * the given secret and checked the same way, so the webhook endpoint is exercised for real.
 */
export class FakePaymentsAdapter implements PaymentsAdapter {
  readonly name = 'fake';
  /** Every payment it was asked to take, by reference: transfers to account numbers and card payments. */
  readonly deposits = new Map<
    string,
    {
      amountKobo: number;
      status: PaymentStatus['status'];
      paidKobo: number;
      senderName: string | null;
      card?: CardDetails | null;
      refundedKobo?: number;
    }
  >();
  readonly refunds = new Map<
    string,
    { reference: string; amountKobo: number; status: RefundStatus; needsAccount?: boolean }
  >();
  /** The status the next refund call answers with. */
  nextRefundStatus: RefundStatus = 'pending';
  /** When set, the next refund call is refused outright with this message. */
  rejectNextRefund: string | null = null;
  /** When set, the next refund call doesn't reach the fake bank at all, as when the provider is down. */
  unreachableNextRefund = false;
  /** The next refund is made, but its answer is lost on the way back, as a dropped connection would. */
  loseNextRefundAnswer = false;
  /** Saved cards' tokens whose customers removed them. */
  readonly forgotten: string[] = [];
  /**
   * What the next card charge does, then back to success: taken, turned down, held for the customer to
   * confirm with their bank, never reaching the provider, or taken with its answer lost on the way back.
   */
  nextCharge: 'success' | 'declined' | 'needs_action' | 'unreachable' | 'lost' = 'success';
  /** Every card charge asked for. */
  readonly charges: Array<{ reference: string; amountKobo: number; token: string; email: string }> = [];
  private cards = 0;
  readonly transfers = new Map<string, { amountKobo: number; recipientCode: string; status: TransferStatus }>();
  /** Account names the fake bank knows, by "bankCode:accountNumber". */
  readonly accounts = new Map<string, string>();
  /** The status the next transfer call answers with. */
  nextTransferStatus: TransferStatus = 'pending';
  /** When set, the next transfer call is refused outright, as Paystack does for a bad recipient. */
  rejectNextTransfer: string | null = null;
  transferFeeKobo = 1_000;
  providerBalanceKobo = 0;
  feeBps = 150;

  /**
   * @param autoPayAfterMs Development only: pretend each transfer arrives this long after the account
   * number is issued, so the apps can be tried end to end without moving money. 0 turns it off.
   */
  constructor(
    readonly webhookSecret: string,
    private readonly autoPayAfterMs = 0,
  ) {}

  private readonly autoPaid = new Set<(reference: string) => void>();
  private ussdCodes = 0;

  /**
   * Development: told of each payment the fake bank makes by itself, as a webhook would tell the API. Each service
   * listening takes the references that are its own.
   */
  whenAutoPaid(listener: (reference: string) => void) {
    this.autoPaid.add(listener);
  }

  /** Development: the money for a payment arrives by itself a moment later. */
  private payLater(reference: string) {
    if (this.autoPayAfterMs <= 0) return;
    setTimeout(() => this.payByItself(reference), this.autoPayAfterMs).unref?.();
  }

  /** What development auto-pay does once its delay passes: the money arrives, and the API is told. */
  payByItself(reference: string) {
    if (this.deposits.get(reference)?.status !== 'pending') return;
    this.pay(reference);
    for (const listener of this.autoPaid) listener(reference);
  }

  async createTransferDeposit(input: { reference: string; amountKobo: number; expiresAt: Date }) {
    this.deposits.set(input.reference, {
      amountKobo: input.amountKobo,
      status: 'pending',
      paidKobo: 0,
      senderName: null,
    });
    this.payLater(input.reference);
    return {
      accountNumber: '9900000001',
      accountName: 'Jiffo Checkout',
      bankName: 'Test Bank',
      expiresAt: input.expiresAt,
    };
  }

  async ussdBanks() {
    return [
      { code: '737', name: 'GTBank' },
      { code: '966', name: 'Zenith Bank' },
    ];
  }

  async startUssdPayment(input: { reference: string; amountKobo: number; bank: string }) {
    this.deposits.set(input.reference, {
      amountKobo: input.amountKobo,
      status: 'pending',
      paidKobo: 0,
      senderName: null,
    });
    this.payLater(input.reference);
    return { code: `*${input.bank}*000*${++this.ussdCodes}#` };
  }

  /** The customer's transfer arrives. Returns the signed webhook to post to the API. */
  pay(reference: string, options: { amountKobo?: number; senderName?: string } = {}) {
    const deposit = this.deposits.get(reference);
    if (!deposit) throw new Error(`No fake deposit ${reference}`);
    deposit.status = 'success';
    deposit.paidKobo = options.amountKobo ?? deposit.amountKobo;
    deposit.senderName = options.senderName ?? null;
    this.providerBalanceKobo += deposit.paidKobo - this.fee(deposit.paidKobo);
    return this.webhook('charge.success', { id: Math.floor(Math.random() * 1e9), reference });
  }

  private fee(amount: number) {
    return Math.min(Math.floor((amount * this.feeBps) / 10_000), 200_000);
  }

  async verifyPayment(reference: string): Promise<PaymentStatus> {
    const d = this.deposits.get(reference);
    if (!d) throw new PaystackError(404, 'Transaction reference not found');
    return {
      status: d.status,
      amountKobo: d.status === 'success' ? d.paidKobo : d.amountKobo,
      feesKobo: d.status === 'success' ? this.fee(d.paidKobo) : 0,
      currency: 'NGN',
      senderName: d.senderName,
      senderBank: d.senderName ? 'Test Bank' : null,
      providerId: d.status === 'success' ? `FAKE_${reference}` : null,
      card: d.status === 'success' ? (d.card ?? null) : null,
    };
  }

  /**
   * The fake checkout. With auto-pay on (development), the card is taken at once and the checkout is our own
   * page coming back, so adding a card can be tried end to end; otherwise a test pays it with payCard().
   */
  async startCardPayment(input: { reference: string; amountKobo: number; callbackUrl: string }) {
    this.deposits.set(input.reference, {
      amountKobo: input.amountKobo,
      status: 'pending',
      paidKobo: 0,
      senderName: null,
    });
    if (this.autoPayAfterMs > 0) {
      this.payCard(input.reference);
      const back = new URL(input.callbackUrl);
      back.searchParams.set('reference', input.reference);
      return { checkoutUrl: back.toString() };
    }
    return { checkoutUrl: `https://checkout.fake.test/${input.reference}` };
  }

  /** The customer pays on the checkout with a card. Returns the signed webhook to post to the API. */
  payCard(reference: string, card: Partial<CardDetails> & { reusable?: boolean } = {}) {
    const payment = this.deposits.get(reference);
    if (!payment) throw new Error(`No fake payment ${reference}`);
    const { reusable = true, ...given } = card;
    const details: CardDetails = {
      token: `AUTH_fake_${++this.cards}`,
      brand: 'visa',
      last4: '4081',
      expMonth: 12,
      expYear: 2030,
      bank: 'Test Bank',
      ...given,
      fingerprint: given.fingerprint ?? `SIG_${given.last4 ?? '4081'}_${given.expMonth ?? 12}_${given.expYear ?? 2030}`,
    };
    payment.status = 'success';
    payment.paidKobo = payment.amountKobo;
    payment.card = reusable ? details : null;
    this.providerBalanceKobo += payment.paidKobo - this.fee(payment.paidKobo);
    return this.webhook('charge.success', { id: Math.floor(Math.random() * 1e9), reference });
  }

  async chargeCard(input: { reference: string; amountKobo: number; token: string; email: string }) {
    const outcome = this.nextCharge;
    this.nextCharge = 'success';
    if (outcome === 'unreachable') {
      throw unavailable('payments_unavailable', 'Payments are not reachable right now. Try again shortly.');
    }
    this.charges.push(input);
    const declined = outcome === 'declined' || this.forgotten.includes(input.token);
    this.deposits.set(input.reference, {
      amountKobo: input.amountKobo,
      status: declined ? 'failed' : 'pending',
      paidKobo: 0,
      senderName: null,
    });
    if (declined) return { status: 'failed' as const, actionUrl: null, reason: 'Declined' };
    if (outcome === 'needs_action') {
      return { status: 'pending' as const, actionUrl: `https://checkout.fake.test/${input.reference}`, reason: null };
    }
    this.takeCharge(input.reference);
    if (outcome === 'lost') {
      throw unavailable('payments_unavailable', 'Payments are not reachable right now. Try again shortly.');
    }
    return { status: 'success' as const, actionUrl: null, reason: null };
  }

  /** The customer confirms a held charge with their bank, or doesn't. Returns the signed webhook. */
  authorizeCharge(reference: string, approve = true) {
    const charge = this.deposits.get(reference);
    if (!charge || charge.status !== 'pending') throw new Error(`No fake charge waiting under ${reference}`);
    if (!approve) {
      charge.status = 'failed';
      return null;
    }
    this.takeCharge(reference);
    return this.webhook('charge.success', { id: Math.floor(Math.random() * 1e9), reference });
  }

  private takeCharge(reference: string) {
    const charge = this.deposits.get(reference)!;
    charge.status = 'success';
    charge.paidKobo = charge.amountKobo;
    this.providerBalanceKobo += charge.paidKobo - this.fee(charge.paidKobo);
  }

  /** The card is declined, or the customer gives up on the checkout. */
  failCard(reference: string) {
    const payment = this.deposits.get(reference);
    if (!payment) throw new Error(`No fake payment ${reference}`);
    payment.status = 'failed';
  }

  async refund(input: { reference: string; providerId?: string | null; amountKobo: number }) {
    if (this.unreachableNextRefund) {
      this.unreachableNextRefund = false;
      throw unavailable('payments_unavailable', 'Payments are not reachable right now. Try again shortly.');
    }
    if (this.rejectNextRefund) {
      const message = this.rejectNextRefund;
      this.rejectNextRefund = null;
      throw new PaystackError(400, message);
    }
    const payment = this.deposits.get(input.reference);
    if (!payment || payment.status !== 'success') throw new PaystackError(404, 'Transaction not found');
    const left = payment.paidKobo - (payment.refundedKobo ?? 0);
    if (input.amountKobo > left) {
      throw new PaystackError(400, 'Refund amount cannot be more than the transaction amount');
    }
    const refundId = `RF_${this.refunds.size + 1}_${input.reference}`;
    const status = this.nextRefundStatus;
    this.refunds.set(refundId, { reference: input.reference, amountKobo: input.amountKobo, status });
    // Taken from the balance as soon as the provider accepts it, as real providers do; a refused one isn't.
    if (status !== 'failed') {
      payment.refundedKobo = (payment.refundedKobo ?? 0) + input.amountKobo;
      this.providerBalanceKobo -= input.amountKobo;
    }
    if (this.loseNextRefundAnswer) {
      this.loseNextRefundAnswer = false;
      throw unavailable('payments_unavailable', 'Payments are not reachable right now. Try again shortly.');
    }
    return { refundId, status };
  }

  async listRefunds(input: { reference: string }) {
    return [...this.refunds]
      .filter(([, r]) => r.reference === input.reference)
      .map(([refundId, r]) => ({ refundId, amountKobo: r.amountKobo, status: r.status }));
  }

  /**
   * The bank finishes (or bounces) a refund, or the provider holds it for the customer's bank account
   * (needs-attention, as Paystack does for some transfers). Returns the signed webhook.
   */
  settleRefund(refundId: string, status: 'processed' | 'failed' | 'needs-attention') {
    const refund = this.refunds.get(refundId);
    if (!refund) throw new Error(`No fake refund ${refundId}`);
    if (status === 'needs-attention') {
      refund.needsAccount = true;
      return this.webhook('refund.needs-attention', {
        id: Math.floor(Math.random() * 1e9),
        status,
        transaction_reference: refund.reference,
      });
    }
    refund.needsAccount = false;
    // A refund that bounces is put back in the balance, and the payment can be refunded again.
    if (status === 'failed' && refund.status !== 'failed') {
      this.providerBalanceKobo += refund.amountKobo;
      const payment = this.deposits.get(refund.reference);
      if (payment) payment.refundedKobo = (payment.refundedKobo ?? 0) - refund.amountKobo;
    }
    refund.status = status;
    return this.webhook(`refund.${status}`, {
      id: Math.floor(Math.random() * 1e9),
      status,
      transaction_reference: refund.reference,
    });
  }

  async verifyRefund(refundId: string) {
    const refund = this.refunds.get(refundId);
    if (!refund) throw new PaystackError(404, 'Refund not found');
    if (refund.needsAccount) return { status: refund.status, reason: 'needs-attention', needsAccount: true };
    return { status: refund.status, reason: refund.status };
  }

  async forgetCard(token: string) {
    this.forgotten.push(token);
  }

  async listBanks() {
    return [
      { code: '058', name: 'Guaranty Trust Bank' },
      { code: '044', name: 'Access Bank' },
    ];
  }

  /** Accounts named after whoever asked, in development. */
  private readonly assumed = new Set<string>();

  /**
   * Development only: with auto-pay on, an account the fake bank doesn't know is taken to be in the expected
   * name, so a payout account can be added when trying the app end to end. Accounts set up by tests are
   * never renamed.
   */
  async resolveAccount(bankCode: string, accountNumber: string, expectedName?: string) {
    const key = `${bankCode}:${accountNumber}`;
    if (this.autoPayAfterMs > 0 && expectedName && (!this.accounts.has(key) || this.assumed.has(key))) {
      this.accounts.set(key, expectedName.toUpperCase());
      this.assumed.add(key);
    }
    const name = this.accounts.get(key);
    if (!name) throw new PaystackError(422, 'Could not resolve account name');
    return { accountName: name };
  }

  async createRecipient(input: { bankCode: string; accountNumber: string }) {
    return { recipientCode: `RCP_${input.bankCode}_${input.accountNumber}` };
  }

  async transfer(input: { reference: string; amountKobo: number; recipientCode: string }): Promise<TransferResult> {
    const existing = this.transfers.get(input.reference);
    if (existing) throw new PaystackError(400, 'Duplicate Transaction Reference');
    if (this.rejectNextTransfer) {
      const message = this.rejectNextTransfer;
      this.rejectNextTransfer = null;
      throw new PaystackError(400, message);
    }
    const status = this.nextTransferStatus;
    this.transfers.set(input.reference, { amountKobo: input.amountKobo, recipientCode: input.recipientCode, status });
    if (status !== 'failed') this.providerBalanceKobo -= input.amountKobo + this.transferFeeKobo;
    return {
      status,
      transferCode: `TRF_${input.reference}`,
      feeKobo: status === 'success' ? this.transferFeeKobo : undefined,
    };
  }

  /** The bank settles (or bounces) a transfer. Returns the signed webhook. */
  settleTransfer(reference: string, status: 'success' | 'failed') {
    const transfer = this.transfers.get(reference);
    if (!transfer) throw new Error(`No fake transfer ${reference}`);
    if (status === 'failed' && transfer.status !== 'failed')
      this.providerBalanceKobo += transfer.amountKobo + this.transferFeeKobo;
    transfer.status = status;
    return this.webhook(status === 'success' ? 'transfer.success' : 'transfer.failed', {
      id: Math.floor(Math.random() * 1e9),
      reference,
    });
  }

  async verifyTransfer(reference: string) {
    const t = this.transfers.get(reference);
    if (!t) throw new PaystackError(404, 'Transfer not found');
    return { status: t.status, feeKobo: t.status === 'success' ? this.transferFeeKobo : undefined };
  }

  async balance() {
    return this.providerBalanceKobo;
  }

  webhook(event: string, data: Record<string, unknown>) {
    const body = Buffer.from(JSON.stringify({ event, data }));
    return { body, signature: createHmac('sha512', this.webhookSecret).update(body).digest('hex') };
  }

  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>) {
    if (!signatureMatches(this.webhookSecret, rawBody, header(headers, 'x-paystack-signature'))) return null;
    return classify(JSON.parse(rawBody.toString('utf8')), rawBody);
  }

  parseTransferApproval(rawBody: Buffer, headers: Record<string, string | string[] | undefined>) {
    return approvalOf(this.webhookSecret, rawBody, headers);
  }

  /** A transfer approval request as Paystack sends one, signed. For tests. */
  approvalRequest(data: Record<string, unknown>) {
    const body = Buffer.from(JSON.stringify(data));
    return { body, signature: createHmac('sha512', this.webhookSecret).update(body).digest('hex') };
  }
}

export class FlutterwaveError extends PaymentsProviderError {
  constructor(status: number, message: string) {
    super(status, message);
    this.name = 'FlutterwaveError';
  }
}

interface FlutterwaveEnvelope<T> {
  status: string;
  message: string;
  data: T;
  /** A charge the bank wants the customer to confirm: where they do it; for USSD, the code to dial. */
  meta?: { authorization?: { mode?: string; redirect?: string; note?: string } } | null;
}

/**
 * The banks Flutterwave takes USSD payments from, by its code for each. Unverified against Flutterwave's docs
 * (they couldn't be reached): check the list in its dashboard before going live.
 */
const FLUTTERWAVE_USSD: Bank[] = [
  { code: '044', name: 'Access Bank' },
  { code: '050', name: 'Ecobank' },
  { code: '070', name: 'Fidelity Bank' },
  { code: '011', name: 'First Bank' },
  { code: '214', name: 'FCMB' },
  { code: '058', name: 'GTBank' },
  { code: '082', name: 'Keystone Bank' },
  { code: '221', name: 'Stanbic IBTC' },
  { code: '232', name: 'Sterling Bank' },
  { code: '032', name: 'Union Bank' },
  { code: '033', name: 'UBA' },
  { code: '215', name: 'Unity Bank' },
  { code: '035', name: 'Wema Bank' },
  { code: '057', name: 'Zenith Bank' },
];

/** Flutterwave works in naira; the core in kobo. */
const toKobo = (naira: number | string | null | undefined) => Math.round(Number(naira ?? 0) * 100);
const toNaira = (kobo: number) => Number((kobo / 100).toFixed(2));

const FLW_TRANSFER: Record<string, TransferStatus> = { SUCCESSFUL: 'success', FAILED: 'failed' };

/** A Flutterwave transfer as the core sees it. */
const fromFlwTransfer = (t: { status: string; fee?: number | null; complete_message?: string }) => ({
  status: FLW_TRANSFER[t.status] ?? ('pending' as TransferStatus),
  reason: t.complete_message || t.status,
  feeKobo: t.fee === undefined || t.fee === null ? undefined : toKobo(t.fee),
});

/**
 * Flutterwave's dates, such as "2026-11-13 3:00:00 PM", carry no time zone: they are Lagos time (UTC+1,
 * no summer time). A date with its own zone is read as it is. Null when it can't be read.
 */
export function parseFlutterwaveDate(text: string | undefined): Date | null {
  if (!text) return null;
  const local = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i.exec(text.trim());
  if (local) {
    const [, y, mo, d, h, mi, sec, ampm] = local;
    let hour = Number(h);
    if (ampm) hour = (hour % 12) + (ampm.toUpperCase() === 'PM' ? 12 : 0);
    return new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), hour - 1, Number(mi), Number(sec ?? 0)));
  }
  const zoned = new Date(text);
  return Number.isNaN(zoned.getTime()) ? null : zoned;
}

interface FlutterwaveCard {
  first_6digits?: string;
  last_4digits?: string;
  type?: string;
  token?: string;
  /** MM/YY */
  expiry?: string;
}

/**
 * The card a Flutterwave payment was made with, when it has a token to charge it by. Flutterwave gives no mark
 * for the card itself, so its first six and last four digits and its expiry stand in, hashed.
 */
function flutterwaveCard(c: FlutterwaveCard | null | undefined): CardDetails | null {
  const expiry = /^(\d{1,2})\/(\d{2})$/.exec(c?.expiry ?? '');
  if (!c?.token || !c.last_4digits || !expiry) return null;
  const mark = `${c.first_6digits ?? ''}:${c.last_4digits}:${c.expiry}`;
  return {
    token: c.token,
    fingerprint: createHash('sha256').update(mark).digest('hex').slice(0, 32),
    brand: (c.type || 'card').trim().toLowerCase(),
    last4: c.last_4digits,
    expMonth: Number(expiry[1]),
    expYear: 2000 + Number(expiry[2]),
    bank: null,
  };
}

/**
 * Completed (with or without a suffix, as in Flutterwave's own completed-mpgs) is back with the customer;
 * anything on its way (pending-bank-transfer, say) is pending.
 */
const flutterwaveRefund = (status: string): RefundStatus =>
  status.startsWith('completed') || status === 'successful'
    ? 'processed'
    : status === 'failed' || status === 'declined'
      ? 'failed'
      : 'pending';

/** How long a one-time Flutterwave account lasts when its expiry can't be read. */
const FLW_ACCOUNT_MINUTES = 60;

/**
 * Flutterwave (v3). Bank payments are one-time account numbers and USSD codes; payouts are transfers straight to
 * the agent's bank details. Webhooks carry the secret hash set in the Flutterwave dashboard, and every one is
 * checked again with the API before money moves. Endpoints follow Flutterwave's official Node SDK and its
 * v3 API reference.
 */
export class FlutterwavePaymentsAdapter implements PaymentsAdapter {
  readonly name = 'flutterwave';

  constructor(
    private readonly secretKey: string,
    /** The "secret hash" set for webhooks in the Flutterwave dashboard. */
    private readonly secretHash: string,
    /** The name customers see on the account number they transfer to. */
    private readonly businessName: string,
    private readonly baseUrl = 'https://api.flutterwave.com',
    private readonly fetchImpl: typeof fetch = providerFetch,
  ) {}

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    return (await this.callWithMeta<T>(method, path, body)).data;
  }

  private async callWithMeta<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<FlutterwaveEnvelope<T>> {
    const { res, json } = await paymentsRequest<FlutterwaveEnvelope<T>>(this.fetchImpl, `${this.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.secretKey}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok || json?.status !== 'success') {
      throw new FlutterwaveError(res.status, json?.message ?? `Flutterwave answered ${res.status}`);
    }
    return json;
  }

  async createTransferDeposit(input: { reference: string; amountKobo: number; email: string; expiresAt: Date }) {
    const data = await this.call<{ account_number: string; bank_name: string; expiry_date?: string }>(
      'POST',
      '/v3/virtual-account-numbers',
      {
        email: input.email,
        is_permanent: false,
        tx_ref: input.reference,
        amount: toNaira(input.amountKobo),
        narration: this.businessName,
      },
    );
    // The earlier of theirs and ours, so nobody is shown a time after the account stops taking money.
    const theirs = parseFlutterwaveDate(data.expiry_date) ?? new Date(Date.now() + FLW_ACCOUNT_MINUTES * 60_000);
    return {
      accountNumber: data.account_number,
      accountName: this.businessName,
      bankName: data.bank_name,
      expiresAt: theirs < input.expiresAt ? theirs : input.expiresAt,
    };
  }

  async ussdBanks() {
    return FLUTTERWAVE_USSD;
  }

  /**
   * A USSD charge: the code to dial comes back in the answer's meta, and the payment once the customer has dialled
   * it. Unverified against Flutterwave's docs (they couldn't be reached).
   */
  async startUssdPayment(input: { reference: string; amountKobo: number; email: string; bank: string }) {
    const answer = await this.callWithMeta<unknown>('POST', '/v3/charges?type=ussd', {
      tx_ref: input.reference,
      account_bank: input.bank,
      amount: toNaira(input.amountKobo),
      currency: 'NGN',
      email: input.email,
    });
    const code = answer.meta?.authorization?.note;
    if (!code) throw new FlutterwaveError(502, 'Flutterwave gave no USSD code to dial');
    return { code };
  }

  async verifyPayment(reference: string): Promise<PaymentStatus> {
    let data: {
      id?: number | string;
      status: string;
      amount: number;
      app_fee?: number | null;
      currency: string;
      payment_type?: string;
      card?: FlutterwaveCard | null;
      meta?: { originatorname?: string; bankname?: string } | null;
    };
    try {
      data = await this.call('GET', `/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`);
    } catch (error) {
      // Flutterwave has no payment under this reference yet: still waiting. Any other refusal is an error.
      if (error instanceof FlutterwaveError && /no transaction/i.test(error.message)) {
        return {
          status: 'pending',
          amountKobo: 0,
          feesKobo: 0,
          currency: 'NGN',
          senderName: null,
          senderBank: null,
          providerId: null,
          card: null,
        };
      }
      throw error;
    }
    const status = data.status === 'successful' ? 'success' : data.status === 'failed' ? 'failed' : 'pending';
    return {
      status,
      amountKobo: toKobo(data.amount),
      feesKobo: toKobo(data.app_fee),
      currency: data.currency,
      senderName: data.meta?.originatorname ?? null,
      senderBank: data.meta?.bankname ?? null,
      providerId: data.id === undefined || data.id === null ? null : String(data.id),
      card: data.payment_type === 'card' ? flutterwaveCard(data.card) : null,
    };
  }

  async startCardPayment(input: { reference: string; amountKobo: number; email: string; callbackUrl: string }) {
    const data = await this.call<{ link: string }>('POST', '/v3/payments', {
      tx_ref: input.reference,
      amount: toNaira(input.amountKobo),
      currency: 'NGN',
      redirect_url: input.callbackUrl,
      payment_options: 'card',
      customer: { email: input.email },
      customizations: { title: this.businessName },
    });
    return { checkoutUrl: data.link };
  }

  /** Tokenized charges, in naira. A refusal comes back as an error answer or as a failed charge. */
  async chargeCard(input: { reference: string; amountKobo: number; token: string; email: string }) {
    let answer: FlutterwaveEnvelope<{ status?: string; processor_response?: string | null } | null>;
    try {
      answer = await this.callWithMeta('POST', '/v3/tokenized-charges', {
        token: input.token,
        currency: 'NGN',
        country: 'NG',
        amount: toNaira(input.amountKobo),
        email: input.email,
        tx_ref: input.reference,
      });
    } catch (error) {
      if (chargeRefused(error)) return { status: 'failed' as const, actionUrl: null, reason: (error as Error).message };
      throw error;
    }
    const data = answer.data;
    if (data?.status === 'successful') return { status: 'success' as const, actionUrl: null, reason: null };
    if (data?.status === 'failed') {
      return { status: 'failed' as const, actionUrl: null, reason: data.processor_response || 'failed' };
    }
    // The bank wants the customer to confirm it, on the page Flutterwave gives: only a secure one is handed on.
    const redirect = answer.meta?.authorization?.redirect;
    const actionUrl = typeof redirect === 'string' && redirect.startsWith('https://') ? redirect : null;
    return { status: 'pending' as const, actionUrl, reason: null };
  }

  /** Flutterwave refunds a payment by its own id for it, which verifyPayment gives. */
  async refund(input: { reference: string; providerId: string | null; amountKobo: number }) {
    if (!input.providerId) throw new Error(`Flutterwave needs its own id for payment ${input.reference} to refund it`);
    const data = await this.call<{ id: number | string; status: string }>(
      'POST',
      `/v3/transactions/${encodeURIComponent(input.providerId)}/refund`,
      { amount: toNaira(input.amountKobo) },
    );
    return { refundId: String(data.id), status: flutterwaveRefund(data.status) };
  }

  async verifyRefund(refundId: string) {
    const data = await this.call<{ status: string }>('GET', `/v3/refunds/${encodeURIComponent(refundId)}`);
    return { status: flutterwaveRefund(data.status), reason: data.status };
  }

  /** Listed by Flutterwave's own id for the payment, the only way it files them. */
  async listRefunds(input: { reference: string; providerId: string | null }) {
    if (!input.providerId) {
      throw new Error(`Flutterwave needs its own id for payment ${input.reference} to list its refunds`);
    }
    const data = await this.call<
      Array<{
        id: number | string;
        amount_refunded: number | string;
        status: string;
        transaction_id?: number | string;
        tx_id?: number | string;
      }>
    >('GET', `/v3/refunds?id=${encodeURIComponent(input.providerId)}`);
    // The list names the payment transaction_id, the refund call tx_id: either is read. Should the lookup
    // miss one all the same, asking again is refused (nothing is given back twice past the payment's amount),
    // and a person is asked to check.
    return (data ?? [])
      .filter((r) => String(r.transaction_id ?? r.tx_id) === input.providerId)
      .map((r) => ({
        refundId: String(r.id),
        amountKobo: toKobo(r.amount_refunded),
        status: flutterwaveRefund(r.status),
      }));
  }

  /** Flutterwave has no call to stop a card token: once it is forgotten here, nothing charges it. */
  async forgetCard(_token: string) {}

  async listBanks() {
    const data = await this.call<Array<{ code: string; name: string }>>('GET', '/v3/banks/NG');
    return data.map((b) => ({ code: b.code, name: b.name }));
  }

  async resolveAccount(bankCode: string, accountNumber: string) {
    const data = await this.call<{ account_name: string }>('POST', '/v3/accounts/resolve', {
      account_number: accountNumber,
      account_bank: bankCode,
    });
    return { accountName: data.account_name };
  }

  /** Flutterwave pays straight to bank details: nothing to register, so the code only marks the account. */
  async createRecipient(input: { name: string; bankCode: string; accountNumber: string }) {
    return { recipientCode: `${input.bankCode}:${input.accountNumber}` };
  }

  async transfer(input: {
    reference: string;
    amountKobo: number;
    bankCode: string;
    accountNumber: string;
    reason: string;
  }) {
    let data: { id: number; status: string; fee?: number | null; complete_message?: string };
    try {
      data = await this.call('POST', '/v3/transfers', {
        account_bank: input.bankCode,
        account_number: input.accountNumber,
        amount: toNaira(input.amountKobo),
        narration: input.reason,
        currency: 'NGN',
        debit_currency: 'NGN',
        reference: input.reference,
      });
    } catch (error) {
      // A reference Flutterwave already has means an earlier try may have gone through: not a refusal,
      // so the payout is never given back on it; it is looked up instead.
      if (error instanceof FlutterwaveError && /duplicate|already exist/i.test(error.message)) {
        throw unavailable('payments_unavailable', `Flutterwave already has transfer ${input.reference}`);
      }
      throw error;
    }
    return { transferCode: String(data.id), ...fromFlwTransfer(data) };
  }

  async verifyTransfer(reference: string, transferCode?: string | null) {
    if (transferCode) {
      return fromFlwTransfer(
        await this.call<{ status: string; fee?: number | null; complete_message?: string }>(
          'GET',
          `/v3/transfers/${encodeURIComponent(transferCode)}`,
        ),
      );
    }
    const data = await this.call<
      Array<{ reference: string; status: string; fee?: number | null; complete_message?: string }>
    >('GET', `/v3/transfers?reference=${encodeURIComponent(reference)}`);
    const found = data.find((t) => t.reference === reference);
    // Not found isn't proof it was never made: the state is unknown, which never gives the money back.
    if (!found) throw new Error(`Flutterwave did not list transfer ${reference}`);
    return fromFlwTransfer(found);
  }

  async balance(currency: string) {
    const data = await this.call<{ available_balance: number }>('GET', `/v3/balances/${encodeURIComponent(currency)}`);
    return toKobo(data.available_balance);
  }

  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): PaymentWebhook | null {
    const given = Buffer.from(header(headers, 'verif-hash') ?? '');
    const expected = Buffer.from(this.secretHash);
    if (!this.secretHash || given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    const body = JSON.parse(rawBody.toString('utf8')) as { event?: string; data?: Record<string, unknown> };
    const data = body.data ?? {};
    const raw = body as Record<string, unknown>;
    const eventKey = eventKeyOf(body.event, data.id ?? data.tx_ref ?? data.reference, rawBody);
    if (body.event === 'charge.completed' && data.tx_ref) {
      return { kind: 'charge', eventKey, reference: String(data.tx_ref), raw };
    }
    if (body.event === 'transfer.completed' && data.reference) {
      return { kind: 'transfer', eventKey, reference: String(data.reference), raw };
    }
    return { kind: 'ignored', eventKey, event: body.event ?? 'unknown', raw };
  }
}
