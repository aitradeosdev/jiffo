import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { GoogleMapsAdapter, MapboxMapsAdapter } from '../src/adapters/maps';
import { TermiiMessagingAdapter } from '../src/adapters/messaging';
import { FlutterwavePaymentsAdapter, PaystackPaymentsAdapter } from '../src/adapters/payments';
import { adminAudit, payments, payoutAccounts, payouts, providerSettings, refunds } from '../src/db/schema';
import { ProvidersService } from '../src/providers/providers.service';
import { SecretBox } from '../src/providers/secret-box';
import {
  adminAs,
  approved,
  createErrand,
  createTestApp,
  deliverWebhook,
  moneyProbes,
  randomPhone,
  signIn,
  type TestApp,
  switchProvider,
  signed,
} from './helpers';

describe('admin: providers', () => {
  let t: TestApp;
  let owner: Awaited<ReturnType<typeof adminAs>>;
  const api = (method: 'get' | 'put' | 'post' | 'delete', path: string, as = owner) =>
    request(t.http)[method](`/v1/admin/providers${path}`).set(as.headers);
  const termii = { config: { senderId: 'Jiffo' }, secrets: { apiKey: 'TL-live-key-0123456789abcd' } };

  beforeAll(async () => {
    t = await createTestApp();
    owner = await adminAs(t, 'owner');
  });
  afterEach(() => vi.restoreAllMocks());
  // The settings are shared by every test file in the run: put them back as they were.
  afterAll(async () => {
    await t.db.delete(providerSettings);
    await t.app.get(ProvidersService).reload();
    await t.close();
  });
  const { paidFor } = moneyProbes(() => t);
  /** What an errand with the usual fee pays before it goes out, when paid from the bank: the fee and service fee. */
  const PAID = 275_000;
  /** A customer's errand to be paid by transfer, and the reference of the account number opened for it. */
  async function transferErrand() {
    const customer = await signIn(t, 'customer');
    const errand = await createErrand(t, customer, { payWith: 'transfer' });
    const asked = await request(t.http)
      .post(`/v1/errands/${errand.id}/pay`)
      .set(customer.headers)
      .send({ method: 'transfer' })
      .expect(200);
    return { customer, errand, payment: asked.body.payment as { reference: string; transfer: Record<string, string> } };
  }
  const statusOf = async (customer: { headers: Record<string, string> }, errandId: string) =>
    (await request(t.http).get(`/v1/errands/${errandId}`).set(customer.headers).expect(200)).body.status as string;

  it('keeps keys encrypted, shows only their last characters, and audits which fields changed', async () => {
    await api('put', '/sms/termii').send(termii).expect(200);
    const [row] = await t.db.select().from(providerSettings).where(eq(providerSettings.provider, 'termii'));
    expect(row!.secrets).toMatch(/^v1\./);
    expect(row!.secrets).not.toContain('TL-live-key');
    expect(row!.config).toEqual({ senderId: 'Jiffo' });

    const list = await api('get', '').expect(200);
    const sms = list.body.categories.find((c: { category: string }) => c.category === 'sms');
    expect(sms).toMatchObject({ active: null, fallback: 'memory' });
    const saved = sms.providers.find((p: { key: string }) => p.key === 'termii');
    expect(saved).toMatchObject({ saved: true, complete: true, secretHints: { apiKey: '••••abcd' } });
    expect(JSON.stringify(list.body)).not.toContain('TL-live-key');

    const [entry] = await t.db.select().from(adminAudit).where(eq(adminAudit.targetId, 'sms:termii'));
    expect(entry!.data).toMatchObject({ changed: expect.arrayContaining(['apiKey', 'senderId']) });
    expect(JSON.stringify(entry!.data)).not.toContain('TL-live-key');

    // An empty secret keeps the saved one; nothing changed, nothing recorded.
    expect(
      (await api('put', '/sms/termii').send({ config: { senderId: 'Jiffo' }, secrets: { apiKey: '' } })).body,
    ).toEqual({ changed: [] });
  });

  it('is for owners only, and takes only the fields a provider has', async () => {
    const ops = await adminAs(t, 'operations');
    await api('get', '', ops).expect(403);
    await api('put', '/sms/termii', ops).send(termii).expect(403);
    expect((await api('put', '/sms/termii').send({ config: { colour: 'red' } })).body.error.code).toBe('unknown_field');
    expect((await api('put', '/sms/termii').send({ config: { apiKey: 'x' } })).body.error.code).toBe(
      'secret_in_config',
    );
    expect((await api('put', '/sms/nobody').send(termii)).status).toBe(404);
    // A key file that isn't one is refused before anything is saved.
    const bad = await api('put', '/push/fcm').send({ secrets: { serviceAccountJson: '{"nope":1}' } });
    expect(bad.body.error.code).toBe('invalid_provider_settings');
    expect(JSON.stringify(bad.body)).not.toContain('nope');
  });

  it('switches a provider on only after a passing test, and sign-in codes then go through it', async () => {
    await api('put', '/sms/termii').send(termii).expect(200);
    expect((await api('post', '/sms/active').send({ provider: 'termii' })).body.error.code).toBe('provider_not_tested');
    vi.spyOn(TermiiMessagingAdapter.prototype, 'check').mockRejectedValueOnce(
      new Error('Termii answered 401: bad key'),
    );
    expect((await api('post', '/sms/termii/test')).body).toEqual({
      ok: false,
      message: 'Termii answered 401: bad key',
    });
    expect((await api('post', '/sms/active').send({ provider: 'termii' })).status).toBe(409);

    vi.spyOn(TermiiMessagingAdapter.prototype, 'check').mockResolvedValue('Connected. Balance: 500 NGN');
    expect((await api('post', '/sms/termii/test')).body).toEqual({ ok: true, message: 'Connected. Balance: 500 NGN' });
    await switchProvider(t, 'sms', 'termii');

    const sent = vi.spyOn(TermiiMessagingAdapter.prototype, 'sendOtp').mockResolvedValue();
    const phone = randomPhone();
    await request(t.http).post('/v1/auth/otp/request').send({ phone }).expect(200);
    expect(sent).toHaveBeenCalledWith(phone, expect.stringMatching(/^\d{6}$/), expect.any(Number));
    expect(t.messaging.lastCodeFor(phone)).toBeUndefined();

    // A changed key needs a new test before it can be switched on again.
    await switchProvider(t, 'sms', null);
    await api('put', '/sms/termii')
      .send({ secrets: { apiKey: 'TL-new-key-9876' } })
      .expect(200);
    expect((await api('post', '/sms/active').send({ provider: 'termii' })).body.error.code).toBe('provider_not_tested');
    // Back on the environment's choice, codes go to the development stand-in again.
    const other = randomPhone();
    await request(t.http).post('/v1/auth/otp/request').send({ phone: other }).expect(200);
    expect(t.messaging.lastCodeFor(other)).toMatch(/^\d{6}$/);
  });

  it("switches maps to Mapbox, and the apps' address search then goes through it", async () => {
    const maps = (await api('get', '').expect(200)).body.categories.find(
      (c: { category: string }) => c.category === 'maps',
    );
    expect(maps.providers.map((p: { key: string }) => p.key)).toEqual(expect.arrayContaining(['google', 'mapbox']));
    await api('put', '/maps/mapbox')
      .send({ secrets: { accessToken: 'pk.mapbox-token-0123456789wxyz' } })
      .expect(200);
    // Not switched on without a token for the apps' map: they would have no map to put its places on.
    expect(
      (await api('get', '').expect(200)).body.categories
        .find((c: { category: string }) => c.category === 'maps')
        .providers.find((p: { key: string }) => p.key === 'mapbox'),
    ).toMatchObject({ complete: false });
    await api('put', '/maps/mapbox')
      .send({ config: { publicToken: 'pk.app-token-0123456789' } })
      .expect(200);
    const [row] = await t.db.select().from(providerSettings).where(eq(providerSettings.provider, 'mapbox'));
    expect(row!.secrets).not.toContain('pk.mapbox-token');
    vi.spyOn(MapboxMapsAdapter.prototype, 'check').mockResolvedValue('Connected. Place search works.');
    expect((await api('post', '/maps/mapbox/test')).body).toEqual({
      ok: true,
      message: 'Connected. Place search works.',
    });
    await switchProvider(t, 'maps', 'mapbox');
    try {
      const search = vi
        .spyOn(MapboxMapsAdapter.prototype, 'autocomplete')
        .mockResolvedValue([{ placeId: 'dXJuOm1ieHBvaTox', title: 'Shoprite', subtitle: 'Lekki, Lagos' }]);
      vi.spyOn(MapboxMapsAdapter.prototype, 'place').mockResolvedValue({
        placeId: 'dXJuOm1ieHBvaTox',
        name: 'Shoprite',
        address: 'Lekki-Epe Expressway, Lekki, Lagos',
        lat: 6.4442,
        lng: 3.4761,
        region: 'Lagos',
      });
      const customer = await signIn(t, 'customer');
      const found = await request(t.http)
        .get('/v1/places/autocomplete?q=shoprite&session=s-1')
        .set(customer.headers)
        .expect(200);
      expect(found.body).toEqual([{ placeId: 'dXJuOm1ieHBvaTox', title: 'Shoprite', subtitle: 'Lekki, Lagos' }]);
      expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: 'shoprite', sessionToken: 's-1' }));
      const picked = await request(t.http)
        .get('/v1/places/dXJuOm1ieHBvaTox?session=s-1')
        .set(customer.headers)
        .expect(200);
      expect(picked.body).toMatchObject({ name: 'Shoprite', lat: 6.4442, lng: 3.4761, stateCode: 'LA' });
      // Mapbox ids are base64: whatever characters one has, it reaches Mapbox as it was suggested.
      const odd = 'dXJu+Om1i/eHBvaT0x==';
      await request(t.http)
        .get(`/v1/places/${encodeURIComponent(odd)}?session=s-1`)
        .set(customer.headers)
        .expect(200);
      expect(MapboxMapsAdapter.prototype.place).toHaveBeenLastCalledWith(odd, 's-1');
    } finally {
      await switchProvider(t, 'maps', null);
    }
  });

  it('has the panel and the apps draw the map of the maps provider in use, with its public keys only', async () => {
    const places = async () =>
      (await request(t.http).get('/v1/admin/service-areas?country=NG').set(owner.headers).expect(200)).body.map;
    const config = async () => (await request(t.http).get('/v1/config/NG').expect(200)).body.map;
    // The tests' maps provider is the stand-in: there is no map of its own to draw.
    expect(await places()).toEqual({ engine: null, key: null });
    expect(await config()).toEqual({ engine: null, key: null });
    // A secret token in a field phones and browsers see is refused, without saying it back.
    for (const field of ['publicToken', 'panelToken']) {
      const refused = await api('put', '/maps/mapbox')
        .send({ config: { [field]: 'sk.secret-token-0123456789' }, secrets: { accessToken: 'pk.server-0123456789' } })
        .expect(400);
      expect(refused.body.error.code).toBe('invalid_provider_settings');
      expect(JSON.stringify(refused.body)).not.toContain('sk.secret');
    }
    await api('put', '/maps/mapbox')
      .send({
        config: { publicToken: 'pk.app-token-for-the-phones', panelToken: 'pk.panel-token-for-the-browser' },
        secrets: { accessToken: 'pk.mapbox-server-token-0123456789' },
      })
      .expect(200);
    await api('put', '/maps/google')
      .send({
        config: { browserKey: 'AIza-browser-key-for-the-panel' },
        secrets: { apiKey: 'AIza-server-key-0123456789' },
      })
      .expect(200);
    vi.spyOn(MapboxMapsAdapter.prototype, 'check').mockResolvedValue('Connected. Place search works.');
    vi.spyOn(GoogleMapsAdapter.prototype, 'check').mockResolvedValue('Connected. Place search works.');
    expect((await api('post', '/maps/mapbox/test')).body.ok).toBe(true);
    expect((await api('post', '/maps/google/test')).body.ok).toBe(true);
    await switchProvider(t, 'maps', 'mapbox');
    try {
      // Mapbox's search results go on Mapbox's map, and Google's on Google's: each provider's terms ask it.
      expect(await places()).toEqual({ engine: 'mapbox', key: 'pk.panel-token-for-the-browser' });
      expect(await config()).toEqual({ engine: 'mapbox', key: 'pk.app-token-for-the-phones' });
      // With no token of its own for the panel, the apps' one. Changing the live provider waits for a second admin.
      const cleared = await approved(t, 'owner', (h) =>
        request(t.http)
          .put('/v1/admin/providers/maps/mapbox')
          .set(h)
          .send({ config: { publicToken: 'pk.app-token-for-the-phones', panelToken: '' } }),
      );
      expect(cleared.status).toBe(200);
      expect(await places()).toEqual({ engine: 'mapbox', key: 'pk.app-token-for-the-phones' });

      await switchProvider(t, 'maps', 'google');
      expect(await places()).toEqual({ engine: 'google', key: 'AIza-browser-key-for-the-panel' });
      // The apps' Google keys are built into them, so none is sent.
      expect(await config()).toEqual({ engine: 'google', key: null });
      // The server's own keys reach neither.
      const both = JSON.stringify([await places(), await config()]);
      expect(both).not.toContain('server');
    } finally {
      await switchProvider(t, 'maps', null);
    }
  });

  it("doesn't count a test of settings saved over while it ran, and takes keys again after a key change", async () => {
    await api('put', '/sms/termii').send(termii).expect(200);
    vi.spyOn(TermiiMessagingAdapter.prototype, 'check').mockImplementation(async () => {
      // Saved again while the test was talking to Termii.
      await t.db.update(providerSettings).set({ updatedAt: new Date() }).where(eq(providerSettings.provider, 'termii'));
      return 'Connected';
    });
    expect((await api('post', '/sms/termii/test')).body).toEqual({
      ok: false,
      message: 'The settings changed during the test. Test again.',
    });

    // As if SECRETS_KEY had changed: the stored keys can't be read, and saving new ones works.
    const other = new SecretBox('cd'.repeat(32)).seal(JSON.stringify({ apiKey: 'old' }), 'provider:sms:termii');
    await t.db.update(providerSettings).set({ secrets: other }).where(eq(providerSettings.provider, 'termii'));
    await api('put', '/sms/termii')
      .send({ secrets: { apiKey: 'TL-after-rotation-5555' } })
      .expect(200);
    const list = await api('get', '').expect(200);
    const sms = list.body.categories.find((c: { category: string }) => c.category === 'sms');
    expect(sms.providers.find((p: { key: string }) => p.key === 'termii')).toMatchObject({
      complete: true,
      secretHints: { apiKey: '••••5555' },
    });
  });

  it('keeps a key bound to its provider', () => {
    const box = new SecretBox('ab'.repeat(32));
    const sealed = box.seal('secret', 'provider:sms:termii');
    expect(box.open(sealed, 'provider:sms:termii')).toBe('secret');
    expect(() => box.open(sealed, 'provider:payments:paystack')).toThrow();
    expect(() => new SecretBox('cd'.repeat(32)).open(sealed, 'provider:sms:termii')).toThrow();
  });

  it('finishes payments with the provider that started them, and pays out through the one switched on', async () => {
    // An errand paid by transfer into an account number the development bank opened, then Paystack is switched on.
    const { customer, errand, payment } = await transferErrand();
    const agent = await signIn(t, 'agent');
    await request(t.http).patch('/v1/me').set(agent.headers).send({ lastName: 'Bakare' }).expect(200);
    t.payments.accounts.set('058:0222333444', 'TUNDE BAKARE');
    await signed(t, agent).put('/v1/payout-account').send({ bankCode: '058', accountNumber: '0222333444' }).expect(200);
    const credited = await approved(t, 'finance', (h) =>
      request(t.http).post('/v1/admin/money/adjustments').set(h).send({
        personId: agent.userId,
        account: 'agent_available',
        direction: 'credit',
        amountKobo: 300_000,
        note: 'Test earnings for the payout switch',
        requestId: crypto.randomUUID(),
      }),
    );
    expect(credited.status).toBe(200);

    await api('put', '/payments/paystack')
      .send({ secrets: { secretKey: 'sk_test_abcdefgh1234' } })
      .expect(200);
    vi.spyOn(PaystackPaymentsAdapter.prototype, 'balance').mockResolvedValue(1_000_000);
    await api('post', '/payments/paystack/test').expect(200);
    await switchProvider(t, 'payments', 'paystack');

    const verify = vi.spyOn(PaystackPaymentsAdapter.prototype, 'verifyPayment');
    await deliverWebhook(t, t.payments.pay(payment.reference)).expect(200);
    expect(verify).not.toHaveBeenCalled();
    expect(await paidFor(errand.id)).toBe(PAID);
    expect(await statusOf(customer, errand.id)).toBe('requested');

    const recipient = vi
      .spyOn(PaystackPaymentsAdapter.prototype, 'createRecipient')
      .mockResolvedValue({ recipientCode: 'RCP_paystack_1' });
    const transfer = vi
      .spyOn(PaystackPaymentsAdapter.prototype, 'transfer')
      .mockResolvedValue({ status: 'pending', transferCode: 'TRF_1', reason: '', feeKobo: undefined });
    const res = await signed(t, agent)
      .post('/v1/wallet/withdrawals')
      .send({ requestId: randomUUID(), amountKobo: 200_000, speed: 'instant' })
      .expect(201);
    expect(recipient).toHaveBeenCalledWith({ name: 'TUNDE BAKARE', bankCode: '058', accountNumber: '0222333444' });
    expect(transfer).toHaveBeenCalledWith(expect.objectContaining({ recipientCode: 'RCP_paystack_1' }));
    const [payout] = await t.db.select().from(payouts).where(eq(payouts.id, res.body.id));
    expect(payout).toMatchObject({ provider: 'paystack', providerTransferCode: 'TRF_1', status: 'processing' });
    const [account] = await t.db.select().from(payoutAccounts).where(eq(payoutAccounts.userId, agent.userId));
    expect(account).toMatchObject({ provider: 'paystack', recipientCode: 'RCP_paystack_1' });

    // Paystack can't be removed while it is in use or has a payout to finish.
    expect((await api('delete', '/payments/paystack')).body.error.code).toBe('provider_active');
    await switchProvider(t, 'payments', null);
    expect((await api('delete', '/payments/paystack')).body.error.code).toBe('provider_in_use');
    await t.db.update(payouts).set({ status: 'failed' }).where(eq(payouts.id, payout!.id));
    // Nor while a payment it took isn't settled either way, or money is on its way back through it.
    const [paid] = await t.db.select().from(payments).where(eq(payments.reference, payment.reference));
    const [open] = await t.db
      .insert(payments)
      .values({
        ...paid!,
        id: undefined,
        reference: `open-${randomUUID()}`,
        requestKey: null,
        provider: 'paystack',
        status: 'pending',
        completedAt: null,
      })
      .returning();
    expect((await api('delete', '/payments/paystack')).body.error.code).toBe('provider_in_use');
    await t.db.update(payments).set({ status: 'failed', completedAt: new Date() }).where(eq(payments.id, open!.id));
    const [back] = await t.db
      .insert(refunds)
      .values({
        paymentId: open!.id,
        userId: customer.userId,
        countryCode: 'NG',
        provider: 'paystack',
        amountKobo: 10_000,
        reason: 'errand',
        status: 'pending',
      })
      .returning();
    expect((await api('delete', '/payments/paystack')).body.error.code).toBe('provider_in_use');
    await t.db.update(refunds).set({ status: 'processed', completedAt: new Date() }).where(eq(refunds.id, back!.id));
    await api('delete', '/payments/paystack').expect(200);
  });

  it('takes a Flutterwave payment for an errand from its webhook, checked with the secret hash', async () => {
    await api('put', '/payments/flutterwave')
      .send({ config: { businessName: 'Jiffo' }, secrets: { secretKey: 'FLWSECK_TEST-x', secretHash: 'hash-abc-123' } })
      .expect(200);
    vi.spyOn(FlutterwavePaymentsAdapter.prototype, 'balance').mockResolvedValue(0);
    await api('post', '/payments/flutterwave/test').expect(200);
    await switchProvider(t, 'payments', 'flutterwave');

    vi.spyOn(FlutterwavePaymentsAdapter.prototype, 'createTransferDeposit').mockResolvedValue({
      accountNumber: '7824822527',
      accountName: 'Jiffo',
      bankName: 'WEMA BANK',
      expiresAt: new Date(Date.now() + 1_800_000),
    });
    const { customer, errand, payment } = await transferErrand();
    expect(payment.transfer).toMatchObject({ accountNumber: '7824822527', bankName: 'WEMA BANK' });
    const [row] = await t.db.select().from(payments).where(eq(payments.reference, payment.reference));
    expect(row!.provider).toBe('flutterwave');

    const verify = vi.spyOn(FlutterwavePaymentsAdapter.prototype, 'verifyPayment');
    // The webhook can arrive before the API shows the payment: answered as not done, so it comes again.
    verify.mockResolvedValueOnce({
      status: 'pending',
      amountKobo: 0,
      feesKobo: 0,
      currency: 'NGN',
      senderName: null,
      senderBank: null,
      providerId: null,
      card: null,
    });
    verify.mockResolvedValue({
      status: 'success',
      amountKobo: PAID,
      feesKobo: 3_500,
      currency: 'NGN',
      senderName: null,
      senderBank: null,
      providerId: '288200108',
      card: null,
    });
    const hook = JSON.stringify({ event: 'charge.completed', data: { id: 99, tx_ref: payment.reference } });
    const send = (hash: string) =>
      request(t.http)
        .post('/v1/webhooks/flutterwave')
        .set('content-type', 'application/json')
        .set('verif-hash', hash)
        .send(hook);
    await send('wrong').expect(401);
    await send('hash-abc-123').expect(500);
    expect(await paidFor(errand.id)).toBe(0);
    await send('hash-abc-123').expect(200);
    expect(await paidFor(errand.id)).toBe(PAID);
    expect(await statusOf(customer, errand.id)).toBe('requested');
    await switchProvider(t, 'payments', null);
  });
});
