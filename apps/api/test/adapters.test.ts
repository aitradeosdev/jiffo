import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { AfricasTalkingMessagingAdapter, TermiiMessagingAdapter } from '../src/adapters/messaging';
import { AfricasTalkingCallsAdapter, TwilioCallsAdapter } from '../src/adapters/calls';
import { FcmPushAdapter } from '../src/adapters/push';
import { FlutterwavePaymentsAdapter, parseFlutterwaveDate, PaystackPaymentsAdapter } from '../src/adapters/payments';
import { GoogleMapsAdapter, MapboxMapsAdapter } from '../src/adapters/maps';
import { createHmac } from 'node:crypto';
import { decrypt, encrypt } from '../src/common/crypto';
import { liveKeysOnly, loadConfig, testSignInCodesAllowed } from '../src/config/app-config';
import { isPaystackTestKey, moneyKey } from '../src/providers/builders';
import { BullMqErrandTimers, type ErrandTimerJob } from '../src/timers/errand-timers';

type Call = { url: string; init: RequestInit };
function fakeFetch(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  const impl = (async (url: string | URL, init: RequestInit = {}) => {
    const call = { url: String(url), init };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { impl, calls };
}

describe('Termii messaging', () => {
  it('sends the code on the DND route without the plus sign', async () => {
    const { impl, calls } = fakeFetch(() => new Response('{"message":"Successfully Sent"}', { status: 200 }));
    await new TermiiMessagingAdapter('key-1', 'Jiffo', 'https://api.example.test', impl).sendOtp(
      '+2348031234567',
      '123456',
      300,
    );
    expect(calls[0]!.url).toBe('https://api.example.test/api/sms/send');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      api_key: 'key-1',
      to: '2348031234567',
      from: 'Jiffo',
      sms: expect.stringContaining('123456'),
      type: 'plain',
      channel: 'dnd',
    });
  });

  it('reports a provider failure as unavailable', async () => {
    const { impl } = fakeFetch(() => new Response('nope', { status: 500 }));
    const adapter = new TermiiMessagingAdapter('k', 'Jiffo', 'https://api.example.test', impl);
    await expect(adapter.sendOtp('+2348031234567', '123456', 300)).rejects.toMatchObject({ status: 503 });
  });
});

describe('FCM push', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account = JSON.stringify({
    project_id: 'jiffo-test',
    client_email: 'push@jiffo-test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });

  it('authenticates once, sends one message per token and reports dead tokens', async () => {
    const { impl, calls } = fakeFetch(({ url, init }) => {
      if (url.includes('oauth2')) return Response.json({ access_token: 'ya29.test', expires_in: 3600 });
      const token = JSON.parse(String(init.body)).message.token;
      if (token === 'dead')
        return new Response('{"error":{"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}', {
          status: 404,
        });
      return Response.json({ name: 'projects/jiffo-test/messages/1' });
    });
    const adapter = new FcmPushAdapter(account, impl);
    const n = { title: 'Hi', body: 'There', data: { errandId: 'e1' } };

    expect(await adapter.send(['live', 'dead'], n)).toEqual({ invalidTokens: ['dead'] });
    await adapter.send(['live'], n);

    expect(calls.filter((c) => c.url.includes('oauth2'))).toHaveLength(1);
    const sends = calls.filter((c) => new URL(c.url).hostname === 'fcm.googleapis.com');
    expect(sends[0]!.url).toBe('https://fcm.googleapis.com/v1/projects/jiffo-test/messages:send');
    expect((sends[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer ya29.test');
    expect(JSON.parse(String(sends[0]!.init.body)).message).toMatchObject({
      notification: { title: 'Hi', body: 'There' },
      data: { errandId: 'e1' },
    });
  });

  it('rings for an offer: its own Android channel with sound, and time-sensitive with sound on iPhone', async () => {
    const { impl, calls } = fakeFetch(({ url }) =>
      url.includes('oauth2')
        ? Response.json({ access_token: 'ya29.test', expires_in: 3600 })
        : Response.json({ name: 'projects/jiffo-test/messages/1' }),
    );
    const adapter = new FcmPushAdapter(account, impl);
    await adapter.send(['live'], { title: 'New errand', body: 'Parcel', ring: true, tag: 'offer-1' });
    await adapter.send(['live'], { title: 'Errand complete', body: 'Paid' });
    const [offer, plain] = calls
      .filter((c) => new URL(c.url).hostname === 'fcm.googleapis.com')
      .map((c) => JSON.parse(String(c.init.body)).message);
    expect(offer).toMatchObject({
      // Tagged, so the app can find the push the phone showed and take it off once the offer has ended.
      android: { priority: 'high', notification: { channel_id: 'offers', sound: 'default', tag: 'offer-1' } },
      apns: {
        headers: { 'apns-priority': '10' },
        payload: { aps: { sound: 'default', 'interruption-level': 'time-sensitive' } },
      },
    });
    expect(plain.android.notification).toBeUndefined();
    expect(plain.apns.payload).toBeUndefined();
  });

  it('needs a complete service account', () => {
    expect(() => new FcmPushAdapter('{"project_id":"x"}')).toThrow(/client_email/);
  });
});

describe('Paystack payments', () => {
  const ok = (data: unknown, meta?: unknown) => Response.json({ status: true, message: 'ok', data, meta });

  it('asks for a one-time transfer account with our reference and expiry', async () => {
    const { impl, calls } = fakeFetch(() =>
      ok({
        status: 'pending_bank_transfer',
        account_number: '9876543210',
        account_name: 'PAYSTACK-TITAN CHECKOUT',
        bank: { name: 'Paystack-Titan', slug: 'paystack-titan' },
        account_expires_at: '2026-11-13T10:30:00.000Z',
      }),
    );
    const adapter = new PaystackPaymentsAdapter('sk_test_1', 'https://api.example.test', impl);
    const expiresAt = new Date('2026-11-13T10:30:00.000Z');
    const account = await adapter.createTransferDeposit({
      reference: 'jd-1',
      amountKobo: 500_000,
      email: 'u@customers.jiffoapp.com',
      expiresAt,
    });
    expect(account).toEqual({
      accountNumber: '9876543210',
      accountName: 'PAYSTACK-TITAN CHECKOUT',
      bankName: 'Paystack-Titan',
      expiresAt,
    });
    expect(calls[0]!.url).toBe('https://api.example.test/charge');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer sk_test_1');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      email: 'u@customers.jiffoapp.com',
      amount: 500_000,
      reference: 'jd-1',
      bank_transfer: { account_expires_at: '2026-11-13T10:30:00.000Z' },
    });
  });

  it('gives a USSD code to dial from GTBank, under our reference', async () => {
    const { impl, calls } = fakeFetch(() =>
      ok({
        reference: 'je-2',
        status: 'pay_offline',
        display_text: 'Please dial *737*33*4*18791# on your mobile phone to complete the transaction',
        ussd_code: '*737*33*4*18791#',
      }),
    );
    const adapter = new PaystackPaymentsAdapter('sk_test_1', 'https://api.example.test', impl);
    expect(await adapter.ussdBanks()).toEqual([{ code: '737', name: 'GTBank' }]);
    expect(
      await adapter.startUssdPayment({
        reference: 'je-2',
        amountKobo: 275_000,
        email: 'u@customers.jiffoapp.com',
        bank: '737',
      }),
    ).toEqual({ code: '*737*33*4*18791#' });
    expect(calls[0]!.url).toBe('https://api.example.test/charge');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      email: 'u@customers.jiffoapp.com',
      amount: 275_000,
      reference: 'je-2',
      ussd: { type: '737' },
    });
    // No code to give the customer is no payment they can make.
    const bare = new PaystackPaymentsAdapter(
      'sk',
      'https://api.example.test',
      fakeFetch(() => ok({ status: 'pay_offline' })).impl,
    );
    await expect(
      bare.startUssdPayment({ reference: 'je-3', amountKobo: 1, email: 'u@customers.jiffoapp.com', bank: '737' }),
    ).rejects.toThrow(/no USSD code/);
  });

  it('reads the verified amount, fees and sender', async () => {
    const { impl, calls } = fakeFetch(() =>
      ok({
        status: 'success',
        amount: 499_000,
        fees: 7_485,
        currency: 'NGN',
        authorization: { sender_name: 'ADA OBI', sender_bank: 'GTBank' },
      }),
    );
    const status = await new PaystackPaymentsAdapter('sk', 'https://api.example.test', impl).verifyPayment('jd-1');
    expect(calls[0]!.url).toBe('https://api.example.test/transaction/verify/jd-1');
    expect(status).toEqual({
      status: 'success',
      amountKobo: 499_000,
      feesKobo: 7_485,
      currency: 'NGN',
      senderName: 'ADA OBI',
      senderBank: 'GTBank',
      providerId: null,
      card: null,
    });
  });

  it("counts a checkout nobody has paid yet (Paystack's abandoned) as pending, not declined", async () => {
    let answer = 'abandoned';
    const { impl } = fakeFetch(() => ok({ status: answer, amount: 5_000, fees: 0, currency: 'NGN' }));
    const paystack = new PaystackPaymentsAdapter('sk', 'https://api.example.test', impl);
    expect((await paystack.verifyPayment('jc-1')).status).toBe('pending');
    answer = 'ongoing';
    expect((await paystack.verifyPayment('jc-1')).status).toBe('pending');
    answer = 'failed';
    expect((await paystack.verifyPayment('jc-1')).status).toBe('failed');
    answer = 'reversed';
    expect((await paystack.verifyPayment('jc-1')).status).toBe('failed');
  });

  it('starts a card payment on the hosted checkout, cards only, coming back to our page', async () => {
    const { impl, calls } = fakeFetch(() =>
      ok({ authorization_url: 'https://checkout.paystack.com/abc', access_code: 'abc', reference: 'jc-1' }),
    );
    const adapter = new PaystackPaymentsAdapter('sk_test_1', 'https://api.example.test', impl);
    const checkout = await adapter.startCardPayment({
      reference: 'jc-1',
      amountKobo: 5_000,
      email: 'u@customers.jiffoapp.com',
      callbackUrl: 'https://api.jiffo.test/v1/payments/return',
    });
    expect(checkout).toEqual({ checkoutUrl: 'https://checkout.paystack.com/abc' });
    expect(calls[0]!.url).toBe('https://api.example.test/transaction/initialize');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer sk_test_1');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      email: 'u@customers.jiffoapp.com',
      amount: 5_000,
      reference: 'jc-1',
      callback_url: 'https://api.jiffo.test/v1/payments/return',
      channels: ['card'],
    });
  });

  it("reads the card paid with when it can be charged again, and no card when it can't", async () => {
    let authorization: Record<string, unknown> = {
      authorization_code: 'AUTH_abc123',
      bin: '408408',
      last4: '4081',
      exp_month: '12',
      exp_year: '2030',
      channel: 'card',
      card_type: 'visa ',
      bank: 'TEST BANK',
      country_code: 'NG',
      brand: 'Visa',
      reusable: true,
      signature: 'SIG_xyz',
    };
    const { impl, calls } = fakeFetch(() =>
      ok({ id: 302961, status: 'success', amount: 5_000, fees: 75, currency: 'NGN', channel: 'card', authorization }),
    );
    const adapter = new PaystackPaymentsAdapter('sk', 'https://api.example.test', impl);
    expect(await adapter.verifyPayment('jc-1')).toEqual({
      status: 'success',
      amountKobo: 5_000,
      feesKobo: 75,
      currency: 'NGN',
      senderName: null,
      senderBank: null,
      providerId: '302961',
      card: {
        token: 'AUTH_abc123',
        fingerprint: 'SIG_xyz',
        brand: 'visa',
        last4: '4081',
        expMonth: 12,
        expYear: 2030,
        bank: 'TEST BANK',
      },
    });
    expect(calls[0]!.url).toBe('https://api.example.test/transaction/verify/jc-1');
    authorization = { ...authorization, reusable: false };
    expect((await adapter.verifyPayment('jc-1')).card).toBeNull();
    authorization = { channel: 'bank_transfer', sender_name: 'ADA OBI', sender_bank: 'GTBank', reusable: false };
    expect((await adapter.verifyPayment('jc-1')).card).toBeNull();
  });

  it('refunds all or part of a payment, and reads where the refund is', async () => {
    let status = 'pending';
    const { impl, calls } = fakeFetch(({ url }) =>
      url.endsWith('/refund')
        ? ok({ id: 3018284, status: 'pending', amount: 5_000, transaction: { id: 302961, reference: 'jc-1' } })
        : ok({ id: 3018284, status }),
    );
    const adapter = new PaystackPaymentsAdapter('sk', 'https://api.example.test', impl);
    expect(await adapter.refund({ reference: 'jc-1', providerId: '302961', amountKobo: 5_000 })).toEqual({
      refundId: '3018284',
      status: 'pending',
    });
    expect(calls[0]!.url).toBe('https://api.example.test/refund');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ transaction: 'jc-1', amount: 5_000 });
    expect(await adapter.verifyRefund('3018284')).toEqual({ status: 'pending', reason: 'pending' });
    expect(calls[1]!.url).toBe('https://api.example.test/refund/3018284');
    status = 'processing';
    expect((await adapter.verifyRefund('3018284')).status).toBe('pending');
    status = 'processed';
    expect((await adapter.verifyRefund('3018284')).status).toBe('processed');
    status = 'failed';
    expect((await adapter.verifyRefund('3018284')).status).toBe('failed');
    // Waiting at Paystack for the customer's bank details: still on its way, and the reason says why.
    status = 'needs-attention';
    expect(await adapter.verifyRefund('3018284')).toEqual({
      status: 'pending',
      reason: 'needs-attention',
      needsAccount: true,
    });
  });

  it("lists a payment's refunds, so one whose answer was lost is found before it is asked again", async () => {
    const { impl, calls } = fakeFetch(() =>
      ok([
        { id: 11, amount: 5_000, status: 'processed', transaction: 302961 },
        { id: 12, amount: 2_000, status: 'pending', transaction: 302961 },
        // Another payment's refund, in case Paystack lists more than the reference asked for.
        { id: 13, amount: 5_000, status: 'pending', transaction: 999999 },
        { id: 14, amount: 1_000, status: 'needs-attention', transaction: { id: 302961, reference: 'jc-1' } },
      ]),
    );
    const adapter = new PaystackPaymentsAdapter('sk', 'https://api.example.test', impl);
    expect(await adapter.listRefunds({ reference: 'jc-1', providerId: '302961' })).toEqual([
      { refundId: '11', amountKobo: 5_000, status: 'processed' },
      { refundId: '12', amountKobo: 2_000, status: 'pending' },
      { refundId: '14', amountKobo: 1_000, status: 'pending' },
    ]);
    expect(calls[0]!.url).toBe('https://api.example.test/refund?reference=jc-1&perPage=100');
    expect(calls[0]!.init.method).toBe('GET');
  });

  it('charges a saved card by its authorization code, and says when the bank wants the customer', async () => {
    let data: Record<string, unknown> = { status: 'success', reference: 'je-1', gateway_response: 'Approved' };
    const { impl, calls } = fakeFetch(() => ok(data));
    const paystack = new PaystackPaymentsAdapter('sk_test_1', 'https://api.example.test', impl);
    const charge = { reference: 'je-1', amountKobo: 275_000, token: 'AUTH_abc123', email: 'u@customers.jiffoapp.com' };
    expect(await paystack.chargeCard(charge)).toEqual({ status: 'success', actionUrl: null, reason: null });
    expect(calls[0]!.url).toBe('https://api.example.test/transaction/charge_authorization');
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      email: 'u@customers.jiffoapp.com',
      amount: 275_000,
      authorization_code: 'AUTH_abc123',
      reference: 'je-1',
    });
    data = { status: 'failed', reference: 'je-1', gateway_response: 'Insufficient Funds' };
    expect(await paystack.chargeCard(charge)).toEqual({
      status: 'failed',
      actionUrl: null,
      reason: 'Insufficient Funds',
    });
    // The bank wants the customer to confirm it: paused until they do, on Paystack's page.
    data = { paused: true, authorization_url: 'https://checkout.paystack.com/resume/abc', status: 'success' };
    expect(await paystack.chargeCard(charge)).toEqual({
      status: 'pending',
      actionUrl: 'https://checkout.paystack.com/resume/abc',
      reason: null,
    });
    data = { status: 'ongoing', reference: 'je-1' };
    expect(await paystack.chargeCard(charge)).toEqual({ status: 'pending', actionUrl: null, reason: null });
  });

  it('tells a reference Paystack has never seen from other refusals, however it answers', async () => {
    let answer = () =>
      Response.json(
        { status: false, message: 'Transaction reference not found', code: 'transaction_not_found' },
        { status: 400 },
      );
    const { impl } = fakeFetch(() => answer());
    const paystack = new PaystackPaymentsAdapter('sk_test_1', 'https://api.example.test', impl);
    // A charge whose request never reached Paystack: told apart as a 404, so it can be closed.
    await expect(paystack.verifyPayment('je-lost')).rejects.toMatchObject({ status: 404 });
    answer = () => Response.json({ status: false, message: 'Transaction reference not found' }, { status: 404 });
    await expect(paystack.verifyPayment('je-lost')).rejects.toMatchObject({ status: 404 });
    // Anything else keeps its own answer.
    answer = () => Response.json({ status: false, message: 'Invalid key' }, { status: 401 });
    await expect(paystack.verifyPayment('je-lost')).rejects.toMatchObject({ status: 401 });
    answer = () => Response.json({ status: false, message: 'Server error' }, { status: 500 });
    await expect(paystack.verifyPayment('je-lost')).rejects.toMatchObject({ status: 500 });
  });

  it('takes a charge Paystack refuses as declined, and any other answer as not known', async () => {
    let answer = () => Response.json({ status: false, message: 'Invalid authorization code' }, { status: 400 });
    const { impl } = fakeFetch(() => answer());
    const paystack = new PaystackPaymentsAdapter('sk_test_1', 'https://api.example.test', impl);
    const charge = { reference: 'je-1', amountKobo: 275_000, token: 'AUTH_gone', email: 'u@customers.jiffoapp.com' };
    expect(await paystack.chargeCard(charge)).toEqual({
      status: 'failed',
      actionUrl: null,
      reason: 'Invalid authorization code',
    });
    // Not now, a fault at Paystack, or the reference already there from an earlier try: it may have been taken.
    for (const [status, message] of [
      [429, 'Too many requests'],
      [500, 'Server error'],
      [400, 'Duplicate Transaction Reference'],
    ] as const) {
      answer = () => Response.json({ status: false, message }, { status });
      await expect(paystack.chargeCard(charge)).rejects.toThrow();
    }
  });

  it('stops a saved card being charged again', async () => {
    const { impl, calls } = fakeFetch(() => ok(null));
    await new PaystackPaymentsAdapter('sk', 'https://api.example.test', impl).forgetCard('AUTH_abc123');
    expect(calls[0]!.url).toBe('https://api.example.test/customer/deactivate_authorization');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ authorization_code: 'AUTH_abc123' });
  });

  it('passes news of a refund on under the payment it refunds', () => {
    const adapter = new PaystackPaymentsAdapter('sk_live_secret');
    const sign = (payload: unknown) => {
      const body = Buffer.from(JSON.stringify(payload));
      return adapter.parseWebhook(body, {
        'x-paystack-signature': createHmac('sha512', 'sk_live_secret').update(body).digest('hex'),
      });
    };
    expect(
      sign({ event: 'refund.processed', data: { id: 77, status: 'processed', transaction_reference: 'jc-4' } }),
    ).toMatchObject({ kind: 'refund', reference: 'jc-4', eventKey: 'refund.processed:77' });
    expect(
      sign({ event: 'refund.failed', data: { id: 78, status: 'failed', transaction: { id: 9, reference: 'jc-5' } } }),
    ).toMatchObject({ kind: 'refund', reference: 'jc-5', eventKey: 'refund.failed:78' });
  });

  it('maps transfer statuses and errors', async () => {
    let answer = 'reversed';
    const { impl } = fakeFetch(({ url }) =>
      url.includes('/transfer/verify')
        ? ok({ status: answer })
        : Response.json({ status: false, message: 'Insufficient balance' }, { status: 400 }),
    );
    const adapter = new PaystackPaymentsAdapter('sk', 'https://api.example.test', impl);
    expect((await adapter.verifyTransfer('jp-1')).status).toBe('failed');
    // Transfer OTP on in the dashboard: it can still be finalised by hand, so it is pending, never refunded.
    answer = 'otp';
    expect((await adapter.verifyTransfer('jp-1')).status).toBe('pending');
    answer = 'success';
    expect((await adapter.verifyTransfer('jp-1')).status).toBe('success');
    await expect(
      adapter.transfer({ reference: 'jp-2', amountKobo: 1, recipientCode: 'RCP', reason: 'x' }),
    ).rejects.toMatchObject({
      status: 400,
      message: 'Insufficient balance',
    });
  });

  it('pages through the bank list', async () => {
    const { impl, calls } = fakeFetch(({ url }) =>
      url.includes('next=')
        ? ok([{ code: '044', name: 'Access Bank', active: true }], { next: null })
        : ok(
            [
              { code: '058', name: 'GTBank', active: true },
              { code: '999', name: 'Closed', active: false },
            ],
            { next: 'abc' },
          ),
    );
    const banks = await new PaystackPaymentsAdapter('sk', 'https://api.example.test', impl).listBanks();
    expect(banks).toEqual([
      { code: '058', name: 'GTBank' },
      { code: '044', name: 'Access Bank' },
    ]);
    expect(calls).toHaveLength(2);
  });

  it('checks the webhook signature against the raw body', () => {
    const adapter = new PaystackPaymentsAdapter('sk_live_secret');
    const body = Buffer.from(JSON.stringify({ event: 'charge.success', data: { id: 42, reference: 'jd-9' } }));
    const signature = createHmac('sha512', 'sk_live_secret').update(body).digest('hex');
    expect(adapter.parseWebhook(body, { 'x-paystack-signature': signature })).toMatchObject({
      kind: 'charge',
      reference: 'jd-9',
      eventKey: 'charge.success:42',
    });
    expect(adapter.parseWebhook(body, { 'x-paystack-signature': 'nope' })).toBeNull();
    expect(adapter.parseWebhook(Buffer.from(body.toString() + ' '), { 'x-paystack-signature': signature })).toBeNull();
    const transfer = Buffer.from(JSON.stringify({ event: 'transfer.failed', data: { id: 7, reference: 'jp-3' } }));
    const sig = createHmac('sha512', 'sk_live_secret').update(transfer).digest('hex');
    expect(adapter.parseWebhook(transfer, { 'x-paystack-signature': sig })).toMatchObject({
      kind: 'transfer',
      reference: 'jp-3',
    });
  });
  it("takes a charge into a customer's own account number from before as any other, for the core to look up", () => {
    const adapter = new PaystackPaymentsAdapter('sk_live_secret');
    const signed = (payload: unknown) => {
      const body = Buffer.from(JSON.stringify(payload));
      return adapter.parseWebhook(body, {
        'x-paystack-signature': createHmac('sha512', 'sk_live_secret').update(body).digest('hex'),
      });
    };
    expect(
      signed({ event: 'charge.success', data: { id: 1, reference: 'T1', channel: 'dedicated_nuban' } }),
    ).toMatchObject({ kind: 'charge', reference: 'T1' });
    // News about issuing one is no longer anything to act on.
    expect(
      signed({ event: 'dedicatedaccount.assign.success', data: { customer: { customer_code: 'CUS_7' } } }),
    ).toMatchObject({ kind: 'ignored', event: 'dedicatedaccount.assign.success' });
  });
});

describe('Google maps', () => {
  it('searches with the key and field mask, biased to the country', async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({
        suggestions: [
          {
            placePrediction: {
              placeId: 'abc',
              structuredFormat: { mainText: { text: 'Shoprite' }, secondaryText: { text: 'Lekki, Lagos' } },
            },
          },
        ],
      }),
    );
    const maps = new GoogleMapsAdapter('key-1', impl);
    const found = await maps.autocomplete({
      query: 'shoprite',
      countryCode: 'NG',
      near: { lat: 6.4, lng: 3.4 },
      sessionToken: 's1',
    });
    expect(found).toEqual([{ placeId: 'abc', title: 'Shoprite', subtitle: 'Lekki, Lagos' }]);
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['x-goog-api-key']).toBe('key-1');
    expect(headers['x-goog-fieldmask']).toContain('placePrediction');
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({
      input: 'shoprite',
      includedRegionCodes: ['ng'],
      sessionToken: 's1',
    });
  });

  it('reads place details and falls back to an estimate when routing fails', async () => {
    let routes = false;
    const { impl } = fakeFetch(({ url }) => {
      if (url.includes('computeRoutes')) {
        routes = true;
        return new Response('quota', { status: 429 });
      }
      return Response.json({
        id: 'abc',
        displayName: { text: 'Shoprite' },
        formattedAddress: 'Lekki',
        location: { latitude: 6.44, longitude: 3.47 },
        addressComponents: [{ longText: 'Lagos', types: ['administrative_area_level_1', 'political'] }],
      });
    });
    const maps = new GoogleMapsAdapter('key-1', impl);
    expect(await maps.place('abc')).toEqual({
      placeId: 'abc',
      name: 'Shoprite',
      address: 'Lekki',
      lat: 6.44,
      lng: 3.47,
      region: 'Lagos',
    });
    const route = await maps.route([
      { lat: 6.4474, lng: 3.4723 },
      { lat: 6.4311, lng: 3.4158 },
    ]);
    expect(routes).toBe(true);
    expect(route.distanceMeters).toBeGreaterThan(8_000);
  });

  it('treats an unknown place as not found, and other failures as unavailable', async () => {
    let status = 404;
    const { impl } = fakeFetch(() => new Response('{"error":{"status":"NOT_FOUND"}}', { status }));
    const maps = new GoogleMapsAdapter('key-1', impl);
    expect(await maps.place('stale-id')).toBeNull();
    status = 500;
    await expect(maps.place('abc')).rejects.toMatchObject({ status: 503 });
    status = 200;
    const broken = new GoogleMapsAdapter(
      'key-1',
      (async () => new Response('<html>', { status: 200 })) as typeof fetch,
    );
    await expect(broken.place('abc')).rejects.toMatchObject({ status: 503 });
  });

  it('reads the route distance and duration', async () => {
    const { impl, calls } = fakeFetch(() => Response.json({ routes: [{ distanceMeters: 9_120, duration: '1260s' }] }));
    const maps = new GoogleMapsAdapter('key-1', impl);
    const route = await maps.route([
      { lat: 1, lng: 1 },
      { lat: 2, lng: 2 },
      { lat: 3, lng: 3 },
    ]);
    expect(route).toEqual({ distanceMeters: 9_120, durationSeconds: 1_260 });
    expect(JSON.parse(String(calls[0]!.init.body)).intermediates).toHaveLength(1);
  });

  /** A place in Text Search's answer: Nigeria's, of the given types, unless said otherwise. */
  const found = (name: string, types: string[], at: [number, number], country = 'NG') => ({
    displayName: { text: name },
    types,
    location: { latitude: at[0], longitude: at[1] },
    addressComponents: [
      { longText: country === 'NG' ? 'Nigeria' : 'Elsewhere', shortText: country, types: ['country'] },
    ],
  });

  it("finds a state or city by name for the panel's map, with the box Google shows it in", async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({
        places: [
          {
            ...found('Lagos', ['administrative_area_level_1', 'political'], [6.52, 3.58]),
            viewport: { low: { latitude: 6.37, longitude: 2.7 }, high: { latitude: 6.7, longitude: 4.35 } },
          },
        ],
      }),
    );
    const maps = new GoogleMapsAdapter('key-1', impl);
    expect(await maps.locate({ query: 'Lagos State', countryCode: 'NG', kind: 'state' })).toEqual({
      name: 'Lagos',
      lat: 6.52,
      lng: 3.58,
      bounds: { west: 2.7, south: 6.37, east: 4.35, north: 6.7 },
    });
    const [call] = calls;
    expect(call!.url).toBe('https://places.googleapis.com/v1/places:searchText');
    expect(call!.init.headers).toMatchObject({
      'x-goog-api-key': 'key-1',
      'x-goog-fieldmask': 'places.displayName,places.types,places.location,places.viewport,places.addressComponents',
    });
    expect(JSON.parse(String(call!.init.body))).toEqual({
      textQuery: 'Lagos State',
      regionCode: 'ng',
      languageCode: 'en',
      pageSize: 5,
    });
  });

  it("takes the first answer that is a place of the kind asked, in the country: Google's type filter skips place names", async () => {
    const places = [
      found('Lagos State Secretariat', ['local_government_office', 'point_of_interest'], [6.6, 3.36]),
      found('Lagos', ['locality', 'political'], [6.45, 3.39]),
      found('Lagos', ['administrative_area_level_1', 'political'], [6.52, 3.58]),
    ];
    const maps = new GoogleMapsAdapter('key-1', fakeFetch(() => Response.json({ places })).impl);
    expect(await maps.locate({ query: 'Lagos State', countryCode: 'NG', kind: 'state' })).toMatchObject({
      lat: 6.52,
      lng: 3.58,
    });
    expect(await maps.locate({ query: 'Lagos', countryCode: 'NG', kind: 'city' })).toMatchObject({
      lat: 6.45,
      lng: 3.39,
    });
    // The same name in another country, or only a building of that name, is no answer.
    const abroad = [found('Niger', ['country', 'political'], [17.6, 8.08], 'NE')];
    const away = new GoogleMapsAdapter('key-1', fakeFetch(() => Response.json({ places: abroad })).impl);
    expect(await away.locate({ query: 'Niger State', countryCode: 'NG', kind: 'state' })).toBeNull();
    const state = [found('Niger', ['administrative_area_level_1', 'political'], [9.6, 6.55], 'NE')];
    const wrongCountry = new GoogleMapsAdapter('key-1', fakeFetch(() => Response.json({ places: state })).impl);
    expect(await wrongCountry.locate({ query: 'Niger State', countryCode: 'NG', kind: 'state' })).toBeNull();
    const shop = [found('Ikeja City Mall', ['shopping_mall', 'point_of_interest'], [6.61, 3.36])];
    const mall = new GoogleMapsAdapter('key-1', fakeFetch(() => Response.json({ places: shop })).impl);
    expect(await mall.locate({ query: 'Ikeja, Lagos State', countryCode: 'NG', kind: 'city' })).toBeNull();
  });

  it('finds nothing as null, shows a place without a usable box at its point, and a refused key as unavailable', async () => {
    let body: unknown = { places: [] };
    const maps = new GoogleMapsAdapter('key-1', fakeFetch(() => Response.json(body)).impl);
    expect(await maps.locate({ query: 'Nowhere', countryCode: 'NG', kind: 'city' })).toBeNull();
    body = {};
    expect(await maps.locate({ query: 'Nowhere', countryCode: 'NG', kind: 'city' })).toBeNull();
    body = {
      places: [
        {
          ...found('Ikeja', ['locality', 'political'], [6.6, 3.35]),
          // Upside down: not a box to show.
          viewport: { low: { latitude: 6.7, longitude: 3.4 }, high: { latitude: 6.5, longitude: 3.3 } },
        },
      ],
    };
    expect(await maps.locate({ query: 'Ikeja', countryCode: 'NG', kind: 'city' })).toEqual({
      name: 'Ikeja',
      lat: 6.6,
      lng: 3.35,
      bounds: null,
    });
    // Google answers 400 for a key it refuses: that is no "not found", which would send the admin looking by hand.
    for (const status of [400, 403, 500]) {
      const down = new GoogleMapsAdapter('key-1', fakeFetch(() => new Response('{}', { status })).impl);
      await expect(down.locate({ query: 'Ikeja', countryCode: 'NG', kind: 'city' })).rejects.toMatchObject({
        status: 503,
      });
    }
  });

  it('finds the address at a spot chosen on the map with the Geocoding API, passing over a bare plus code', async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({
        status: 'OK',
        results: [
          { types: ['plus_code'], formatted_address: 'CF2X+Q8 Lekki, Nigeria' },
          {
            types: ['street_address'],
            formatted_address: '12 Admiralty Way, Lekki Phase 1, Lekki 106104, Lagos, Nigeria',
            geometry: { location: { lat: 6.4491, lng: 3.4705 } },
            place_id: 'ChIJabc',
          },
          { types: ['neighborhood', 'political'], formatted_address: 'Lekki Phase 1, Lekki, Lagos, Nigeria' },
        ],
      }),
    );
    const maps = new GoogleMapsAdapter('key-1', impl);
    expect(await maps.reverse({ lat: 6.449123, lng: 3.470512 })).toEqual({
      name: '12 Admiralty Way',
      address: '12 Admiralty Way, Lekki Phase 1, Lekki 106104, Lagos, Nigeria',
    });
    const url = new URL(calls[0]!.url);
    expect(`${url.origin}${url.pathname}`).toBe('https://maps.googleapis.com/maps/api/geocode/json');
    expect(url.searchParams.get('latlng')).toBe('6.449123,3.470512');
    expect(url.searchParams.get('language')).toBe('en');
    // The Geocoding API takes its key only in the address.
    expect(url.searchParams.get('key')).toBe('key-1');
  });

  it('finds no address as null, keeps a house number written apart, and says why it failed without the key', async () => {
    const spot = { lat: 6.5, lng: 3.37 };
    let status = 200;
    let body: unknown = { status: 'ZERO_RESULTS', results: [] };
    const maps = new GoogleMapsAdapter('key-1', fakeFetch(() => Response.json(body, { status })).impl);
    expect(await maps.reverse(spot)).toBeNull();
    // A bare plus code, or nothing nearer than the state: nothing to call the spot by.
    body = {
      status: 'OK',
      results: [
        { types: ['plus_code'], formatted_address: 'GC2X+Q8 Lagos, Nigeria' },
        { types: ['administrative_area_level_1', 'political'], formatted_address: 'Lagos, Nigeria' },
        { types: ['country', 'political'], formatted_address: 'Nigeria' },
      ],
    };
    expect(await maps.reverse(spot)).toBeNull();
    body = {
      status: 'OK',
      results: [{ types: ['premise'], formatted_address: '5, Ajose Adeogun Street, Victoria Island, Lagos, Nigeria' }],
    };
    expect(await maps.reverse(spot)).toEqual({
      name: '5 Ajose Adeogun Street',
      address: '5, Ajose Adeogun Street, Victoria Island, Lagos, Nigeria',
    });
    // Google answers a refused key or a used-up quota with 200 and a status of its own.
    for (const refused of ['REQUEST_DENIED', 'OVER_QUERY_LIMIT', 'INVALID_REQUEST']) {
      body = { status: refused, error_message: 'This API key is not authorized to use this service or API.' };
      const failed = await maps.reverse(spot).catch((e: unknown) => e);
      expect((failed as Error).message).toBe(
        `Google answered ${refused}: This API key is not authorized to use this service or API.`,
      );
    }
    status = 500;
    body = {};
    await expect(maps.reverse(spot)).rejects.toThrow('Google answered 500: no details');
    const down = new GoogleMapsAdapter('key-1', (async (url: string | URL) => {
      throw new Error(`connect failed for ${String(url)}`);
    }) as typeof fetch);
    await expect(down.reverse(spot)).rejects.toThrow(/^Google could not be reached$/);
    const broken = new GoogleMapsAdapter(
      'key-1',
      (async () => new Response('<html>', { status: 200 })) as typeof fetch,
    );
    await expect(broken.reverse(spot)).rejects.toThrow('Google sent no addresses');
  });
});

describe('Mapbox maps', () => {
  const TOKEN = 'pk.test-token-1';
  const query = (url: string) => new URL(url).searchParams;

  it('searches with the token and session, in the country, near the person (longitude first)', async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({
        suggestions: [
          {
            name: 'Shoprite',
            mapbox_id: 'dXJuOm1ieHBvaTox',
            feature_type: 'poi',
            place_formatted: 'Lekki, Lagos, Nigeria',
          },
          {
            name: '12 Admiralty Way',
            mapbox_id: 'dXJuOm1ieGFkcjoy',
            feature_type: 'address',
            full_address: '12 Admiralty Way, Lekki',
          },
        ],
      }),
    );
    const maps = new MapboxMapsAdapter(TOKEN, impl);
    const found = await maps.autocomplete({
      query: 'shoprite',
      countryCode: 'NG',
      near: { lat: 6.4, lng: 3.4 },
      sessionToken: 's1',
    });
    expect(found).toEqual([
      { placeId: 'dXJuOm1ieHBvaTox', title: 'Shoprite', subtitle: 'Lekki, Lagos, Nigeria' },
      { placeId: 'dXJuOm1ieGFkcjoy', title: '12 Admiralty Way', subtitle: '12 Admiralty Way, Lekki' },
    ]);
    const url = calls[0]!.url;
    expect(url.startsWith('https://api.mapbox.com/search/searchbox/v1/suggest?')).toBe(true);
    expect(Object.fromEntries(query(url))).toMatchObject({
      q: 'shoprite',
      access_token: TOKEN,
      session_token: 's1',
      country: 'ng',
      proximity: '3.4,6.4',
    });
    // Only kinds with a position to pick: never a category ("Supermarket") or a whole state or country.
    expect(query(url).get('types')!.split(',').sort()).toEqual(
      ['address', 'block', 'city', 'district', 'locality', 'neighborhood', 'place', 'poi', 'street'].sort(),
    );
  });

  it('leaves out suggestions with nothing to pick, such as categories and brands', async () => {
    const { impl } = fakeFetch(() =>
      Response.json({
        suggestions: [
          { name: 'Supermarket', mapbox_id: 'cat-1', feature_type: 'category', place_formatted: '' },
          { name: 'Shoprite', mapbox_id: 'brand-1', feature_type: 'brand', place_formatted: '' },
          { name: 'Shoprite Lekki', mapbox_id: 'poi-1', feature_type: 'poi', place_formatted: 'Lekki, Lagos' },
        ],
      }),
    );
    const found = await new MapboxMapsAdapter(TOKEN, impl).autocomplete({ query: 'shoprite', countryCode: 'NG' });
    expect(found.map((f) => f.placeId)).toEqual(['poi-1']);
  });

  it('reports a refused search as unavailable rather than as no results', async () => {
    const { impl } = fakeFetch(() => new Response('{"message":"Invalid input"}', { status: 422 }));
    await expect(
      new MapboxMapsAdapter(TOKEN, impl).autocomplete({ query: 'lekki', countryCode: 'NG' }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it('takes a state picked as itself as its own state', async () => {
    const { impl } = fakeFetch(() =>
      Response.json({
        features: [
          {
            geometry: { coordinates: [7.49, 9.06] },
            properties: { name: 'Federal Capital Territory', feature_type: 'region', context: { country: {} } },
          },
        ],
      }),
    );
    expect((await new MapboxMapsAdapter(TOKEN, impl).place('region-1'))?.region).toBe('Federal Capital Territory');
  });

  it('makes a session token when the app sent none, as Mapbox needs one', async () => {
    const { impl, calls } = fakeFetch(() => Response.json({ suggestions: [] }));
    await new MapboxMapsAdapter(TOKEN, impl).autocomplete({ query: 'lekki', countryCode: 'NG' });
    expect(query(calls[0]!.url).get('session_token')).toMatch(/^[0-9a-f-]{36}$/);
    expect(query(calls[0]!.url).has('proximity')).toBe(false);
  });

  it('reads place details from retrieve, in the same session: position, address and state', async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({
        type: 'FeatureCollection',
        features: [
          {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [3.4761, 6.4442] },
            properties: {
              name: 'Shoprite',
              mapbox_id: 'dXJuOm1ieHBvaTox',
              full_address: 'Lekki-Epe Expressway, Lekki, Lagos, Nigeria',
              context: { region: { name: 'Lagos', region_code: 'LA' }, country: { country_code: 'NG' } },
            },
          },
        ],
      }),
    );
    const maps = new MapboxMapsAdapter(TOKEN, impl);
    expect(await maps.place('dXJuOm1ieHBvaTox', 's1')).toEqual({
      placeId: 'dXJuOm1ieHBvaTox',
      name: 'Shoprite',
      address: 'Lekki-Epe Expressway, Lekki, Lagos, Nigeria',
      lat: 6.4442,
      lng: 3.4761,
      region: 'Lagos',
    });
    const url = calls[0]!.url;
    expect(url.startsWith('https://api.mapbox.com/search/searchbox/v1/retrieve/dXJuOm1ieHBvaTox?')).toBe(true);
    expect(query(url).get('session_token')).toBe('s1');
  });

  it('treats an unknown place as not found, and other failures as unavailable, never showing the token', async () => {
    let status = 404;
    const { impl } = fakeFetch(() => new Response('{"message":"Not Found"}', { status }));
    const maps = new MapboxMapsAdapter(TOKEN, impl);
    expect(await maps.place('stale-id')).toBeNull();
    status = 200;
    const empty = new MapboxMapsAdapter(TOKEN, (async () => Response.json({ features: [] })) as typeof fetch);
    expect(await empty.place('abc')).toBeNull();
    status = 500;
    const failed = await maps.place('abc').catch((e: unknown) => e);
    expect(failed).toMatchObject({ status: 503 });
    expect(JSON.stringify(failed)).not.toContain(TOKEN);
    const down = new MapboxMapsAdapter(TOKEN, (async () => {
      throw new Error(`connect failed for https://api.mapbox.com/?access_token=${TOKEN}`);
    }) as typeof fetch);
    const offline = await down.autocomplete({ query: 'lekki', countryCode: 'NG' }).catch((e: unknown) => e);
    expect(offline).toMatchObject({ status: 503 });
    expect(String((offline as Error).message)).not.toContain(TOKEN);
    const broken = new MapboxMapsAdapter(TOKEN, (async () => new Response('<html>', { status: 200 })) as typeof fetch);
    await expect(broken.place('abc')).rejects.toMatchObject({ status: 503 });
  });

  it('reads the driving distance and duration through every stop', async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({ code: 'Ok', routes: [{ distance: 9120.4, duration: 1259.6 }] }),
    );
    const maps = new MapboxMapsAdapter(TOKEN, impl);
    const route = await maps.route([
      { lat: 6.4474, lng: 3.4723 },
      { lat: 6.4386, lng: 3.5235 },
      { lat: 6.4311, lng: 3.4158 },
    ]);
    expect(route).toEqual({ distanceMeters: 9_120, durationSeconds: 1_260 });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe('/directions/v5/mapbox/driving/3.4723,6.4474;3.5235,6.4386;3.4158,6.4311');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ access_token: TOKEN, overview: 'false' });
  });

  it('falls back to the straight-line estimate when there is no route or the service fails', async () => {
    const points = [
      { lat: 6.4474, lng: 3.4723 },
      { lat: 6.4311, lng: 3.4158 },
    ];
    for (const respond of [
      () => Response.json({ code: 'NoRoute', routes: [] }),
      () => new Response('{"message":"Too Many Requests"}', { status: 429 }),
      () => new Response('{"code":"InvalidInput"}', { status: 422 }),
    ]) {
      const route = await new MapboxMapsAdapter(TOKEN, fakeFetch(respond).impl).route(points);
      expect(route.distanceMeters).toBeGreaterThan(8_000);
    }
    // More stops than Mapbox takes in one route: estimated without asking.
    const { impl, calls } = fakeFetch(() => Response.json({ code: 'Ok', routes: [{ distance: 1, duration: 1 }] }));
    const many = Array.from({ length: 26 }, (_, i) => ({ lat: 6.4 + i / 1000, lng: 3.4 }));
    expect((await new MapboxMapsAdapter(TOKEN, impl).route(many)).distanceMeters).toBeGreaterThan(1);
    expect(calls).toHaveLength(0);
    expect(await new MapboxMapsAdapter(TOKEN, impl).route([points[0]!])).toEqual({
      distanceMeters: 0,
      durationSeconds: 0,
    });
  });

  it("tests the token for the panel, with Mapbox's own words when it is refused", async () => {
    const ok = new MapboxMapsAdapter(TOKEN, fakeFetch(() => Response.json({ suggestions: [] })).impl);
    expect(await ok.check()).toBe('Connected. Place search works.');
    const refused = new MapboxMapsAdapter(
      TOKEN,
      fakeFetch(() => new Response('{"message":"Invalid Token"}', { status: 401 })).impl,
    );
    await expect(refused.check()).rejects.toThrow('Mapbox answered 401: Invalid Token');
    // A redirect says where it pointed (providerFetch's own words, with no token); other errors, which may
    // quote the address called, token and all, don't.
    const moved = new MapboxMapsAdapter(TOKEN, (async () => {
      throw new Error(
        "The provider answered with a redirect to https://elsewhere.example/, which isn't followed. Check its address.",
      );
    }) as typeof fetch);
    await expect(moved.check()).rejects.toThrow('redirect to https://elsewhere.example/');
    const down = new MapboxMapsAdapter(TOKEN, (async () => {
      throw new Error(`fetch failed for https://api.mapbox.com/?access_token=${TOKEN}`);
    }) as typeof fetch);
    await expect(down.check()).rejects.toThrow(/^Mapbox couldn't be reached$/);
  });

  it("finds a state or city by name for the panel's map, with its box, from Mapbox's geocoding in the country", async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({
        features: [
          {
            geometry: { coordinates: [3.58, 6.52] },
            properties: { name: 'Lagos', feature_type: 'region', bbox: [2.7, 6.37, 4.35, 6.7] },
          },
        ],
      }),
    );
    const maps = new MapboxMapsAdapter(TOKEN, impl);
    expect(await maps.locate({ query: 'Lagos State', countryCode: 'NG', kind: 'state' })).toEqual({
      name: 'Lagos',
      lat: 6.52,
      lng: 3.58,
      bounds: { west: 2.7, south: 6.37, east: 4.35, north: 6.7 },
    });
    const url = calls[0]!.url;
    expect(url.startsWith('https://api.mapbox.com/search/geocode/v6/forward?')).toBe(true);
    expect(query(url).get('q')).toBe('Lagos State');
    expect(query(url).get('country')).toBe('ng');
    expect(query(url).get('types')).toBe('region');
    expect(query(url).get('limit')).toBe('1');
    expect(query(url).get('access_token')).toBe(TOKEN);
    // A city is a town, or a part of one: Lekki is a neighbourhood to Mapbox.
    await maps.locate({ query: 'Lekki, Lagos State', countryCode: 'NG', kind: 'city' });
    expect(query(calls[1]!.url).get('types')).toBe('place,locality,district,neighborhood');
  });

  it('finds nothing as null, shows a place without a box at its point, and never shows the token', async () => {
    let body: unknown = { features: [] };
    const maps = new MapboxMapsAdapter(TOKEN, fakeFetch(() => Response.json(body)).impl);
    expect(await maps.locate({ query: 'Nowhere', countryCode: 'NG', kind: 'city' })).toBeNull();
    body = { features: [{ geometry: { coordinates: [3.35, 6.6] }, properties: { name: 'Ikeja' } }] };
    expect(await maps.locate({ query: 'Ikeja', countryCode: 'NG', kind: 'city' })).toEqual({
      name: 'Ikeja',
      lat: 6.6,
      lng: 3.35,
      bounds: null,
    });
    const down = new MapboxMapsAdapter(TOKEN, fakeFetch(() => new Response('{}', { status: 401 })).impl);
    const failed = await down.locate({ query: 'Ikeja', countryCode: 'NG', kind: 'city' }).catch((e: unknown) => e);
    expect(failed).toMatchObject({ status: 503 });
    expect(JSON.stringify(failed)).not.toContain(TOKEN);
  });

  it('finds the address at a spot chosen on the map from geocoding, the most exact first', async () => {
    const { impl, calls } = fakeFetch(() =>
      Response.json({
        features: [
          {
            geometry: { coordinates: [3.4705, 6.4491] },
            properties: {
              feature_type: 'address',
              name: '12 Admiralty Way',
              place_formatted: 'Lekki Phase 1, Lagos, Nigeria',
              full_address: '12 Admiralty Way, Lekki Phase 1, Lagos, Nigeria',
            },
          },
          { properties: { feature_type: 'neighborhood', name: 'Lekki Phase 1', place_formatted: 'Lagos, Nigeria' } },
        ],
      }),
    );
    const maps = new MapboxMapsAdapter(TOKEN, impl);
    expect(await maps.reverse({ lat: 6.449123, lng: 3.470512 })).toEqual({
      name: '12 Admiralty Way',
      address: '12 Admiralty Way, Lekki Phase 1, Lagos, Nigeria',
    });
    const url = calls[0]!.url;
    expect(url.startsWith('https://api.mapbox.com/search/geocode/v6/reverse?')).toBe(true);
    expect(query(url).get('longitude')).toBe('3.470512');
    expect(query(url).get('latitude')).toBe('6.449123');
    // Nothing as wide as a postcode, a state or the country: none of them names a spot.
    expect(query(url).get('types')).toBe('address,street,neighborhood,locality,place,district');
    expect(query(url).get('language')).toBe('en');
    expect(query(url).get('access_token')).toBe(TOKEN);
  });

  it('names a spot with no full address by its name and where it is, and says why it failed without the token', async () => {
    const spot = { lat: 6.45, lng: 3.43 };
    let status = 200;
    let body: unknown = { features: [] };
    const maps = new MapboxMapsAdapter(TOKEN, fakeFetch(() => Response.json(body, { status })).impl);
    expect(await maps.reverse(spot)).toBeNull();
    body = {
      features: [{ properties: { feature_type: 'neighborhood', name: 'Ikoyi', place_formatted: 'Lagos, Nigeria' } }],
    };
    expect(await maps.reverse(spot)).toEqual({ name: 'Ikoyi', address: 'Ikoyi, Lagos, Nigeria' });
    status = 401;
    body = { message: 'Not Authorized - Invalid Token' };
    await expect(maps.reverse(spot)).rejects.toThrow(/^Mapbox answered 401: Not Authorized - Invalid Token$/);
    const down = new MapboxMapsAdapter(TOKEN, (async (url: string | URL) => {
      throw new Error(`connect failed for ${String(url)}`);
    }) as typeof fetch);
    await expect(down.reverse(spot)).rejects.toThrow(/^Mapbox could not be reached$/);
    const broken = new MapboxMapsAdapter(TOKEN, (async () => new Response('<html>', { status: 200 })) as typeof fetch);
    await expect(broken.reverse(spot)).rejects.toThrow(/^Mapbox sent no addresses$/);
  });
});

describe('PIN encryption', () => {
  it('round-trips and detects tampering', () => {
    const key = randomBytes(32).toString('hex');
    const sealed = encrypt(key, '4821');
    expect(sealed).not.toContain('4821');
    expect(decrypt(key, sealed)).toBe('4821');
    expect(encrypt(key, '4821')).not.toBe(sealed);
    const [iv, tag, body] = sealed.split('.');
    expect(() => decrypt(key, [iv, tag, `${body}A`].join('.'))).toThrow();
    expect(() => decrypt(randomBytes(32).toString('hex'), sealed)).toThrow();
  });
});

describe('config', () => {
  const base = {
    DATABASE_URL: 'postgres://u:p@localhost:5432/db',
    JWT_SECRET: 'x'.repeat(32),
    OTP_SECRET: 'y'.repeat(32),
    PIN_KEY: 'a'.repeat(64),
  };

  it('needs provider credentials when the environment names a provider, and the secrets key in production', () => {
    expect(() => loadConfig({ ...base, MESSAGING_PROVIDER: 'termii' })).toThrow(/TERMII_API_KEY/);
    expect(loadConfig(base)).toMatchObject({ PORT: 3000, MESSAGING_PROVIDER: 'console', TIMER_PROVIDER: 'bullmq' });
    // Providers can be set in the admin panel instead, so production doesn't need them in the environment.
    const live = { ...base, NODE_ENV: 'production', SECRETS_KEY: 'b'.repeat(64) };
    expect(() => loadConfig({ ...live, SECRETS_KEY: undefined })).toThrow(/SECRETS_KEY/);
    expect(() => loadConfig(live)).toThrow(/TRUST_PROXY_HOPS/);
    expect(() => loadConfig({ ...live, TRUST_PROXY_HOPS: '1' })).toThrow(/ADMIN_PANEL_SECRET/);
    expect(() => loadConfig({ ...live, TRUST_PROXY_HOPS: '1', ADMIN_PANEL_SECRET: 'z'.repeat(32) })).toThrow(
      /ADMIN_URL/,
    );
    const allowed = {
      ...live,
      TRUST_PROXY_HOPS: '1',
      ADMIN_PANEL_SECRET: 'z'.repeat(32),
      ADMIN_URL: 'https://admin.jiffoapp.com',
    };
    // Any origin is never allowed in production: the list must be given.
    expect(() => loadConfig(allowed)).toThrow(/CORS_ORIGINS/);
    const origins = { ...allowed, CORS_ORIGINS: 'https://admin.jiffoapp.com' };
    // Each key has one job, and production needs each, all different.
    expect(() => loadConfig(origins)).toThrow(/ID_FINGERPRINT_KEY/);
    const ready = {
      ...origins,
      ID_FINGERPRINT_KEY: 'c'.repeat(64),
      ADMIN_TOTP_KEY: 'd'.repeat(64),
      FIELD_KEY: 'e'.repeat(64),
      ADMIN_TOKEN_SECRET: 'w'.repeat(32),
      SECURITY_CONTACT: 'mailto:security@jiffoapp.com',
      PUBLIC_API_URL: 'https://api.jiffoapp.com',
      ADMIN_API_PORT: '3002',
    };
    expect(loadConfig(ready).TRUST_PROXY_HOPS).toBe(1);
    // The admin API answers on its own port in production, behind the team's access control (D1).
    expect(() => loadConfig({ ...ready, ADMIN_API_PORT: undefined })).toThrow(/ADMIN_API_PORT/);
    expect(() => loadConfig({ ...ready, ADMIN_API_PORT: '3000', PORT: '3000' })).toThrow(/ADMIN_API_PORT/);
    // security.txt needs somewhere to send reports.
    expect(() => loadConfig({ ...ready, SECURITY_CONTACT: undefined })).toThrow(/SECURITY_CONTACT/);
    expect(() => loadConfig({ ...ready, SECURITY_CONTACT: ' , ' })).toThrow(/SECURITY_CONTACT/);
    // Links built from the API's address must work for the apps and providers.
    expect(() => loadConfig({ ...ready, PUBLIC_API_URL: undefined })).toThrow(/PUBLIC_API_URL/);
    expect(() => loadConfig({ ...ready, PUBLIC_API_URL: 'http://api.jiffoapp.com' })).toThrow(/PUBLIC_API_URL/);
    expect(() => loadConfig({ ...ready, PUBLIC_API_URL: 'https://localhost:3000' })).toThrow(/PUBLIC_API_URL/);
    expect(() => loadConfig({ ...ready, FIELD_KEY: undefined })).toThrow(/FIELD_KEY/);
    expect(() => loadConfig({ ...ready, FIELD_KEY: base.PIN_KEY })).toThrow(/all be different/);
    expect(() => loadConfig({ ...ready, ADMIN_PANEL_SECRET: 'too short' })).toThrow(/ADMIN_PANEL_SECRET/);
  });

  it('lets a production-mode test server take test and sandbox keys and show sign-in codes, and only that', () => {
    const production = {
      ...base,
      NODE_ENV: 'production',
      SECRETS_KEY: 'b'.repeat(64),
      TRUST_PROXY_HOPS: '1',
      ADMIN_PANEL_SECRET: 'z'.repeat(32),
      ADMIN_URL: 'https://admin.example.org',
      CORS_ORIGINS: 'https://admin.example.org',
      ID_FINGERPRINT_KEY: 'c'.repeat(64),
      ADMIN_TOTP_KEY: 'd'.repeat(64),
      FIELD_KEY: 'e'.repeat(64),
      ADMIN_TOKEN_SECRET: 'w'.repeat(32),
      SECURITY_CONTACT: 'mailto:security@example.org',
      PUBLIC_API_URL: 'https://api.example.org',
      ADMIN_API_PORT: '3002',
    };
    const real = loadConfig(production);
    expect(liveKeysOnly(real)).toBe(true);
    expect(testSignInCodesAllowed(real)).toBe(false);
    expect(() => moneyKey('sk_test_abc', { production: liveKeysOnly(real) }, isPaystackTestKey, 'Paystack')).toThrow(
      /test key/,
    );
    // A test server: production mode, so no stand-in runs, but nobody real uses it.
    const test = loadConfig({ ...production, TEST_SERVER: 'true' });
    expect(liveKeysOnly(test)).toBe(false);
    expect(testSignInCodesAllowed(test)).toBe(true);
    expect(moneyKey('sk_test_abc', { production: liveKeysOnly(test) }, isPaystackTestKey, 'Paystack')).toBe(
      'sk_test_abc',
    );
    // And never real money there.
    expect(() => moneyKey('sk_live_abc', { production: liveKeysOnly(test) }, isPaystackTestKey, 'Paystack')).toThrow(
      /live key/,
    );
    // Outside production, test keys as ever.
    expect(liveKeysOnly(loadConfig(base))).toBe(false);
  });
});

describe('BullMQ errand timers', () => {
  let timers: BullMqErrandTimers | null = null;
  afterEach(async () => {
    await timers?.onApplicationShutdown();
    timers = null;
  });

  it('fires a job after its delay, once', async () => {
    timers = new BullMqErrandTimers(loadConfig({ ...process.env, TIMER_PROVIDER: 'bullmq' }));
    const fired: ErrandTimerJob[] = [];
    const job: ErrandTimerJob = { errandId: randomUUID(), event: 'auto_release', status: 'photo_pending', version: 7 };
    const done = new Promise<void>((resolve) =>
      timers!.setHandler(async (j) => {
        fired.push(j);
        resolve();
      }),
    );
    timers.onApplicationBootstrap();
    const start = Date.now();
    await timers.schedule(job, 200);
    await timers.schedule(job, 200); // the same timer twice is stored once
    await done;
    expect(Date.now() - start).toBeGreaterThanOrEqual(190);
    await new Promise((r) => setTimeout(r, 300));
    expect(fired).toEqual([job]);
  });
});

describe("Africa's Talking SMS", () => {
  const sent = (statusCode: number, status = 201) =>
    new Response(JSON.stringify({ SMSMessageData: { Recipients: [{ statusCode, status: 'Success' }] } }), { status });

  it('sends the code from the sender ID, and refuses a recipient it did not accept', async () => {
    const { impl, calls } = fakeFetch(() => sent(101));
    await new AfricasTalkingMessagingAdapter('jiffo', 'at-key', 'Jiffo', impl).sendOtp('+2348031234567', '123456', 300);
    expect(calls[0]!.url).toBe('https://api.africastalking.com/version1/messaging');
    expect(calls[0]!.init.headers).toMatchObject({ apikey: 'at-key', accept: 'application/json' });
    const form = new URLSearchParams(String(calls[0]!.init.body));
    expect(Object.fromEntries(form)).toMatchObject({ username: 'jiffo', to: '+2348031234567', from: 'Jiffo' });
    expect(form.get('message')).toContain('123456');

    const refused = fakeFetch(() => sent(403));
    await expect(
      new AfricasTalkingMessagingAdapter('jiffo', 'k', undefined, refused.impl).sendOtp('+2348031234567', '1', 60),
    ).rejects.toMatchObject({ response: { error: { code: 'sms_failed' } } });
    const sandbox = fakeFetch(() => sent(100));
    await new AfricasTalkingMessagingAdapter('sandbox', 'k', undefined, sandbox.impl).sendOtp(
      '+2348031234567',
      '1',
      60,
    );
    expect(sandbox.calls[0]!.url).toBe('https://api.sandbox.africastalking.com/version1/messaging');
    expect(new URLSearchParams(String(sandbox.calls[0]!.init.body)).has('from')).toBe(false);
  });
});

describe('calls providers', () => {
  it("rings the caller through Africa's Talking, and dials the other person on answer", async () => {
    const { impl, calls } = fakeFetch(
      () =>
        new Response(JSON.stringify({ entries: [{ status: 'Queued', sessionId: 'ATVId_1' }], errorMessage: 'None' })),
    );
    const at = new AfricasTalkingCallsAdapter('jiffo', 'at-key', '+2342017001000', impl);
    expect(await at.bridge({ reference: 'call-1', from: '+2348031111111', to: '+2348032222222' })).toEqual({
      providerRef: 'ATVId_1',
    });
    expect(calls[0]!.url).toBe('https://voice.africastalking.com/call');
    expect(Object.fromEntries(new URLSearchParams(String(calls[0]!.init.body)))).toEqual({
      username: 'jiffo',
      from: '+2342017001000',
      to: '+2348031111111',
      clientRequestId: 'call-1',
    });
    expect(at.connect('+2348032222222').body).toContain(
      '<Dial phoneNumbers="+2348032222222" callerId="+2342017001000" record="false"/>',
    );
    expect(at.connect(null).body).toContain('<Say>');

    const failed = fakeFetch(
      () => new Response(JSON.stringify({ entries: [{ status: 'InvalidPhoneNumber', errorMessage: 'bad number' }] })),
    );
    await expect(
      new AfricasTalkingCallsAdapter('jiffo', 'k', '+2342017001000', failed.impl).bridge({
        reference: 'r',
        from: '+1',
        to: '+2',
      }),
    ).rejects.toThrow(/bad number/);
  });

  it('rings the caller through Twilio with the dial instructions in the same request', async () => {
    const { impl, calls } = fakeFetch(
      () => new Response(JSON.stringify({ sid: 'CA123', status: 'queued' }), { status: 201 }),
    );
    const twilio = new TwilioCallsAdapter('AC1', 'token', '+15550001111', impl);
    expect(await twilio.bridge({ reference: 'r', from: '+2348031111111', to: '+2348032222222' })).toEqual({
      providerRef: 'CA123',
    });
    expect(calls[0]!.url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC1/Calls.json');
    expect(calls[0]!.init.headers).toMatchObject({
      authorization: `Basic ${Buffer.from('AC1:token').toString('base64')}`,
    });
    const form = new URLSearchParams(String(calls[0]!.init.body));
    expect(form.get('To')).toBe('+2348031111111');
    expect(form.get('From')).toBe('+15550001111');
    expect(form.get('Twiml')).toBe(
      '<Response><Dial callerId="+15550001111" record="do-not-record"><Number>+2348032222222</Number></Dial></Response>',
    );
    const suspended = fakeFetch(() => new Response(JSON.stringify({ status: 'suspended' })));
    await expect(new TwilioCallsAdapter('AC1', 't', '+1', suspended.impl).check()).rejects.toThrow(/suspended/);
  });
});

describe('Flutterwave payments', () => {
  const ok = (data: unknown) => new Response(JSON.stringify({ status: 'success', message: 'ok', data }));
  const refused = (message: string, status = 400) =>
    new Response(JSON.stringify({ status: 'error', message }), { status });
  const make = (impl: typeof fetch) =>
    new FlutterwavePaymentsAdapter('FLWSECK-test', 'hash-123', 'Jiffo', 'https://api.flutterwave.test', impl);

  it('reads Flutterwave dates as Lagos time', () => {
    expect(parseFlutterwaveDate('2026-11-13 3:00:00 PM')?.toISOString()).toBe('2026-11-13T14:00:00.000Z');
    expect(parseFlutterwaveDate('2026-11-13 12:05:00 AM')?.toISOString()).toBe('2026-11-12T23:05:00.000Z');
    expect(parseFlutterwaveDate('2026-11-13T15:00:00Z')?.toISOString()).toBe('2026-11-13T15:00:00.000Z');
    expect(parseFlutterwaveDate('soon')).toBeNull();
  });

  it('issues a one-time account in naira and checks the payment by our reference, in kobo', async () => {
    const ours = new Date('2026-11-13T14:30:00Z');
    const { impl, calls } = fakeFetch(({ url }) =>
      url.includes('virtual-account-numbers')
        ? ok({ account_number: '7824822527', bank_name: 'WEMA BANK', expiry_date: '2026-11-13 3:00:00 PM' })
        : ok({ status: 'successful', amount: 5000, app_fee: 70, currency: 'NGN', meta: { originatorname: 'ADA OBI' } }),
    );
    const flw = make(impl);
    const account = await flw.createTransferDeposit({
      reference: 'jd-1',
      amountKobo: 500_000,
      email: 'u@customers.jiffoapp.com',
      expiresAt: ours,
    });
    // Theirs is 14:00 UTC, earlier than ours: theirs is shown.
    expect(account).toEqual({
      accountNumber: '7824822527',
      accountName: 'Jiffo',
      bankName: 'WEMA BANK',
      expiresAt: new Date('2026-11-13T14:00:00Z'),
    });
    expect(calls[0]!.url).toBe('https://api.flutterwave.test/v3/virtual-account-numbers');
    expect(calls[0]!.init.headers).toMatchObject({ authorization: 'Bearer FLWSECK-test' });
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({
      is_permanent: false,
      tx_ref: 'jd-1',
      amount: 5000,
    });

    expect(await flw.verifyPayment('jd-1')).toEqual({
      status: 'success',
      amountKobo: 500_000,
      feesKobo: 7_000,
      currency: 'NGN',
      senderName: 'ADA OBI',
      senderBank: null,
      providerId: null,
      card: null,
    });
    expect(calls[1]!.url).toBe('https://api.flutterwave.test/v3/transactions/verify_by_reference?tx_ref=jd-1');

    // Nothing paid yet means waiting; any other refusal is an error, not "waiting".
    expect(
      (await make(fakeFetch(() => refused('No transaction was found for this id')).impl).verifyPayment('x')).status,
    ).toBe('pending');
    await expect(
      make(fakeFetch(() => refused('Invalid authorization key', 401)).impl).verifyPayment('x'),
    ).rejects.toThrow(/Invalid authorization/);
  });

  it('takes card payments on the hosted checkout, in naira, and reads the card paid with', async () => {
    const { impl, calls } = fakeFetch(({ url }) =>
      url.endsWith('/v3/payments')
        ? ok({ link: 'https://checkout.flutterwave.com/v3/hosted/pay/abc' })
        : ok({
            id: 288200108,
            status: 'successful',
            amount: 50,
            app_fee: 0.7,
            currency: 'NGN',
            payment_type: 'card',
            card: {
              first_6digits: '553188',
              last_4digits: '2950',
              issuer: 'MASTERCARD CREDIT',
              country: 'NG',
              type: 'MASTERCARD',
              token: 'flw-t1nf-abc',
              expiry: '09/32',
            },
          }),
    );
    const flw = make(impl);
    expect(
      await flw.startCardPayment({
        reference: 'jc-1',
        amountKobo: 5_000,
        email: 'u@customers.jiffoapp.com',
        callbackUrl: 'https://api.jiffo.test/v1/payments/return',
      }),
    ).toEqual({ checkoutUrl: 'https://checkout.flutterwave.com/v3/hosted/pay/abc' });
    expect(calls[0]!.url).toBe('https://api.flutterwave.test/v3/payments');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      tx_ref: 'jc-1',
      amount: 50,
      currency: 'NGN',
      redirect_url: 'https://api.jiffo.test/v1/payments/return',
      payment_options: 'card',
      customer: { email: 'u@customers.jiffoapp.com' },
      customizations: { title: 'Jiffo' },
    });
    const paid = await flw.verifyPayment('jc-1');
    expect(paid).toMatchObject({ status: 'success', amountKobo: 5_000, feesKobo: 70, providerId: '288200108' });
    expect(paid.card).toEqual({
      token: 'flw-t1nf-abc',
      fingerprint: expect.stringMatching(/^[0-9a-f]{32}$/),
      brand: 'mastercard',
      last4: '2950',
      expMonth: 9,
      expYear: 2032,
      bank: null,
    });
  });

  it("refunds by Flutterwave's own payment id, in naira, and reads the refund", async () => {
    let status = 'completed';
    const { impl, calls } = fakeFetch(({ url }) =>
      url.endsWith('/refund') ? ok({ id: 75923, status: 'pending', amount_refunded: 50 }) : ok({ id: 75923, status }),
    );
    const flw = make(impl);
    expect(await flw.refund({ reference: 'jc-1', providerId: '288200108', amountKobo: 5_000 })).toEqual({
      refundId: '75923',
      status: 'pending',
    });
    expect(calls[0]!.url).toBe('https://api.flutterwave.test/v3/transactions/288200108/refund');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ amount: 50 });
    expect(await flw.verifyRefund('75923')).toEqual({ status: 'processed', reason: 'completed' });
    expect(calls[1]!.url).toBe('https://api.flutterwave.test/v3/refunds/75923');
    status = 'pending-bank-transfer';
    expect((await flw.verifyRefund('75923')).status).toBe('pending');
    // Flutterwave's own example of a finished card refund.
    status = 'completed-mpgs';
    expect((await flw.verifyRefund('75923')).status).toBe('processed');
    status = 'failed';
    expect((await flw.verifyRefund('75923')).status).toBe('failed');
    // Flutterwave refunds by its own id for the payment: without it, there is nothing to ask.
    await expect(flw.refund({ reference: 'jc-1', providerId: null, amountKobo: 5_000 })).rejects.toThrow(/id/);
    // Flutterwave has nothing to call when a card is removed.
    await flw.forgetCard('flw-t1nf-abc');
    expect(calls).toHaveLength(5);
  });

  it('charges a saved card by its token, in naira, and takes a refusal as declined', async () => {
    let answer = () => ok({ id: 4_975_011, tx_ref: 'je-1', status: 'successful', amount: 2_750 });
    const { impl, calls } = fakeFetch(() => answer());
    const flw = make(impl);
    const charge = { reference: 'je-1', amountKobo: 275_000, token: 'flw-t1nf-abc', email: 'u@customers.jiffoapp.com' };
    expect(await flw.chargeCard(charge)).toEqual({ status: 'success', actionUrl: null, reason: null });
    expect(calls[0]!.url).toBe('https://api.flutterwave.test/v3/tokenized-charges');
    expect(calls[0]!.init.method).toBe('POST');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      token: 'flw-t1nf-abc',
      currency: 'NGN',
      country: 'NG',
      amount: 2_750,
      email: 'u@customers.jiffoapp.com',
      tx_ref: 'je-1',
    });
    answer = () => ok({ id: 4_975_012, tx_ref: 'je-1', status: 'failed', processor_response: 'Declined' });
    expect(await flw.chargeCard(charge)).toEqual({ status: 'failed', actionUrl: null, reason: 'Declined' });
    answer = () => refused('Insufficient funds');
    expect(await flw.chargeCard(charge)).toEqual({ status: 'failed', actionUrl: null, reason: 'Insufficient funds' });
    answer = () => ok({ id: 4_975_013, tx_ref: 'je-1', status: 'pending' });
    expect(await flw.chargeCard(charge)).toEqual({ status: 'pending', actionUrl: null, reason: null });
    // The bank wants the customer to confirm it, on the page Flutterwave gives.
    answer = () =>
      new Response(
        JSON.stringify({
          status: 'success',
          message: 'Charge initiated',
          data: { id: 4_975_014, tx_ref: 'je-1', status: 'pending' },
          meta: { authorization: { mode: 'redirect', redirect: 'https://checkout.flutterwave.test/auth/je-1' } },
        }),
      );
    expect(await flw.chargeCard(charge)).toEqual({
      status: 'pending',
      actionUrl: 'https://checkout.flutterwave.test/auth/je-1',
      reason: null,
    });
    // Only a secure page is handed on.
    answer = () =>
      new Response(
        JSON.stringify({
          status: 'success',
          message: 'Charge initiated',
          data: { id: 4_975_015, tx_ref: 'je-1', status: 'pending' },
          meta: { authorization: { mode: 'redirect', redirect: 'http://checkout.flutterwave.test/auth/je-1' } },
        }),
      );
    expect(await flw.chargeCard(charge)).toEqual({ status: 'pending', actionUrl: null, reason: null });
    // A fault at Flutterwave, or a reference it already has from an earlier try: it may have been taken.
    for (const [message, status] of [
      ['Server error', 500],
      ['Duplicate transaction reference', 400],
    ] as const) {
      answer = () => refused(message, status);
      await expect(flw.chargeCard(charge)).rejects.toThrow();
    }
  });

  it('gives a USSD code to dial from the bank picked, in naira', async () => {
    const { impl, calls } = fakeFetch(
      () =>
        new Response(
          JSON.stringify({
            status: 'success',
            message: 'Charge initiated',
            data: { id: 1_254_764, tx_ref: 'je-4', status: 'pending', payment_code: '9858', amount: 2_750 },
            meta: { authorization: { mode: 'ussd', note: '*737*000*9858#' } },
          }),
        ),
    );
    const flw = make(impl);
    expect(await flw.ussdBanks()).toEqual(
      expect.arrayContaining([
        { code: '058', name: 'GTBank' },
        { code: '057', name: 'Zenith Bank' },
        { code: '044', name: 'Access Bank' },
      ]),
    );
    expect(
      await flw.startUssdPayment({
        reference: 'je-4',
        amountKobo: 275_000,
        email: 'u@customers.jiffoapp.com',
        bank: '058',
      }),
    ).toEqual({ code: '*737*000*9858#' });
    expect(calls[0]!.url).toBe('https://api.flutterwave.test/v3/charges?type=ussd');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      tx_ref: 'je-4',
      account_bank: '058',
      amount: 2_750,
      currency: 'NGN',
      email: 'u@customers.jiffoapp.com',
    });
    const bare = make(fakeFetch(() => ok({ id: 1, tx_ref: 'je-5', status: 'pending' })).impl);
    await expect(
      bare.startUssdPayment({ reference: 'je-5', amountKobo: 1, email: 'u@customers.jiffoapp.com', bank: '058' }),
    ).rejects.toThrow(/no USSD code/);
  });

  it("lists a payment's refunds by Flutterwave's own id for it, in kobo", async () => {
    const { impl, calls } = fakeFetch(() =>
      ok([
        { id: 258505, amount_refunded: 50, status: 'completed-mpgs', transaction_id: 288200108 },
        { id: 258506, amount_refunded: 20.5, status: 'pending', transaction_id: 288200108 },
        { id: 258507, amount_refunded: 50, status: 'pending', transaction_id: 1 },
        // Flutterwave's refund call names the payment tx_id instead: read either way.
        { id: 258508, amount_refunded: 50, status: 'completed', tx_id: 288200108 },
        { id: 258509, amount_refunded: 50, status: 'completed' },
      ]),
    );
    const flw = make(impl);
    expect(await flw.listRefunds({ reference: 'jc-1', providerId: '288200108' })).toEqual([
      { refundId: '258505', amountKobo: 5_000, status: 'processed' },
      { refundId: '258506', amountKobo: 2_050, status: 'pending' },
      { refundId: '258508', amountKobo: 5_000, status: 'processed' },
    ]);
    expect(calls[0]!.url).toBe('https://api.flutterwave.test/v3/refunds?id=288200108');
    await expect(flw.listRefunds({ reference: 'jc-1', providerId: null })).rejects.toThrow(/id/);
  });

  it('pays out to bank details and looks transfers up by their id, or by our reference', async () => {
    const { impl, calls } = fakeFetch(({ url }) =>
      url.endsWith('/v3/transfers')
        ? ok({ id: 190626, status: 'NEW', fee: 10.75 })
        : url.endsWith('/v3/transfers/190626')
          ? ok({ id: 190626, status: 'SUCCESSFUL', fee: 10.75 })
          : ok([
              { reference: 'jp-0', status: 'FAILED' },
              { reference: 'jp-1', status: 'SUCCESSFUL', fee: 10.75 },
            ]),
    );
    const flw = make(impl);
    expect(
      await flw.transfer({
        reference: 'jp-1',
        amountKobo: 90_000,
        bankCode: '058',
        accountNumber: '0123456789',
        reason: 'Jiffo earnings',
      }),
    ).toEqual({ status: 'pending', transferCode: '190626', reason: 'NEW', feeKobo: 1_075 });
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({
      account_bank: '058',
      account_number: '0123456789',
      amount: 900,
      reference: 'jp-1',
      currency: 'NGN',
    });
    expect(await flw.verifyTransfer('jp-1', '190626')).toMatchObject({ status: 'success', feeKobo: 1_075 });
    expect(calls[1]!.url).toBe('https://api.flutterwave.test/v3/transfers/190626');
    expect(await flw.verifyTransfer('jp-1')).toMatchObject({ status: 'success' });
    expect(calls[2]!.url).toBe('https://api.flutterwave.test/v3/transfers?reference=jp-1');
    await expect(flw.verifyTransfer('jp-9')).rejects.toThrow(/did not list/);

    // A reference Flutterwave already has may have gone through: never treated as a refusal.
    const duplicate = fakeFetch(() => refused('Duplicate reference: transfer already exists'));
    await expect(
      make(duplicate.impl).transfer({
        reference: 'jp-1',
        amountKobo: 1,
        bankCode: '058',
        accountNumber: '0',
        reason: 'r',
      }),
    ).rejects.toMatchObject({ response: { error: { code: 'payments_unavailable' } } });
  });

  it('trusts a webhook only with the secret hash, and keys one without an id by its body', () => {
    const flw = make(fakeFetch(() => ok({})).impl);
    const body = Buffer.from(
      JSON.stringify({ event: 'charge.completed', data: { id: 1, tx_ref: 'jd-1', status: 'successful' } }),
    );
    expect(flw.parseWebhook(body, { 'verif-hash': 'hash-123' })).toMatchObject({ kind: 'charge', reference: 'jd-1' });
    expect(flw.parseWebhook(body, { 'verif-hash': 'nope' })).toBeNull();
    expect(flw.parseWebhook(body, {})).toBeNull();
    const transfer = Buffer.from(JSON.stringify({ event: 'transfer.completed', data: { id: 2, reference: 'jp-1' } }));
    expect(flw.parseWebhook(transfer, { 'verif-hash': 'hash-123' })).toMatchObject({
      kind: 'transfer',
      reference: 'jp-1',
    });
    const a = flw.parseWebhook(Buffer.from('{"event":"x","data":{"n":1}}'), { 'verif-hash': 'hash-123' })!;
    const b = flw.parseWebhook(Buffer.from('{"event":"x","data":{"n":2}}'), { 'verif-hash': 'hash-123' })!;
    expect(a.eventKey).not.toBe(b.eventKey);
  });
  it("takes a transfer into a customer's permanent account from before as a charge, by its tx_ref", () => {
    const flw = make(fakeFetch(() => ok({})).impl);
    const body = Buffer.from(
      JSON.stringify({
        event: 'charge.completed',
        data: { id: 99, tx_ref: 'jva-6f1c2e7a-1b2c-4d3e-8f90-a1b2c3d4e5f6-m1', status: 'successful' },
      }),
    );
    expect(flw.parseWebhook(body, { 'verif-hash': 'hash-123' })).toMatchObject({
      kind: 'charge',
      reference: 'jva-6f1c2e7a-1b2c-4d3e-8f90-a1b2c3d4e5f6-m1',
    });
  });
});
