import { generateKeyPairSync, randomInt, randomUUID, sign, type KeyObject } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';
import request from 'supertest';
import { needsPasskey } from '@jiffo/shared';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { REASON_HEADER } from '../src/admin/admin.guard';
import type { MemoryEmailAdapter } from '../src/adapters/email';
import type { MemoryMessagingAdapter } from '../src/adapters/messaging';
import type { MemoryPushAdapter } from '../src/adapters/push';
import { DB, type Db } from '../src/db/database.module';
import { ERRAND_TIMERS, type MemoryErrandTimers } from '../src/timers/errand-timers';
import { RECURRING_JOBS, type MemoryRecurringJobs } from '../src/timers/recurring-jobs';
import type { FakePaymentsAdapter } from '../src/adapters/payments';
import type { FakeCallsAdapter } from '../src/adapters/calls';
import { ENV_ADAPTERS, type Adapters } from '../src/providers/env-adapters';
import { MatchingRedis } from '../src/matching/matching-redis';
import {
  admins,
  adminSessions,
  agentApplications,
  agentPresence,
  errandOffers,
  agentSelfieChecks,
  devices,
  errands,
  errandStops,
  journalEntries,
  ledgerAccounts,
  payments,
  postings,
  refunds,
  type AdminRole,
  adminPasskeys,
  sessions,
} from '../src/db/schema';
import { LedgerService } from '../src/money/ledger.service';
import { WalletService } from '../src/money/wallet.service';
import { sha256 } from '../src/common/crypto';
import { SIGNED_HEADERS, signedPayload } from '../src/auth/device-security.service';
import { ATTEST_HEADERS } from '../src/attestation/attestation.types';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { AppName } from '../src/db/schema';

export interface TestApp {
  app: INestApplication;
  http: ReturnType<INestApplication['getHttpServer']>;
  url: string;
  db: Db;
  messaging: MemoryMessagingAdapter;
  push: MemoryPushAdapter;
  email: MemoryEmailAdapter;
  timers: MemoryErrandTimers;
  jobs: MemoryRecurringJobs;
  payments: FakePaymentsAdapter;
  calls: FakeCallsAdapter;
  close: () => Promise<void>;
}

export async function createTestApp(): Promise<TestApp> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = configureApp(moduleRef.createNestApplication({ logger: ['error'], rawBody: true }));
  await app.listen(0, '127.0.0.1');
  const block = await app.get(MatchingRedis).client.incr('test:phone-blocks');
  nextPhone = (block * PHONE_BLOCK) % PHONE_SPACE;
  // The stand-ins behind each provider switch, while no provider is switched on in the panel.
  const env = app.get<Adapters>(ENV_ADAPTERS);
  return {
    app,
    http: app.getHttpServer(),
    url: await app.getUrl(),
    db: app.get(DB),
    messaging: env.sms as MemoryMessagingAdapter,
    push: env.push as MemoryPushAdapter,
    email: env.email as MemoryEmailAdapter,
    timers: app.get(ERRAND_TIMERS),
    jobs: app.get(RECURRING_JOBS),
    payments: env.payments as FakePaymentsAdapter,
    calls: env.calls as FakeCallsAdapter,
    close: () => app.close(),
  };
}

/** A valid Nigerian mobile number nobody else in the run is using. */
/**
 * Nigerian mobile prefixes, one per test worker. Test files run in parallel against one database, and a number
 * asked for twice within the resend wait is refused, so each worker draws its numbers from its own prefix
 * (+234909 is left to staff phones).
 */
const PHONE_PREFIXES = [
  '803',
  '806',
  '813',
  '816',
  '810',
  '814',
  '903',
  '906',
  '703',
  '706',
  '701',
  '708',
  '802',
  '808',
  '812',
  '901',
  '902',
  '904',
  '907',
  '915',
  '805',
  '807',
  '815',
  '811',
  '905',
  '809',
  '817',
  '818',
  '908',
];
const PHONE_PREFIX = PHONE_PREFIXES[Number(process.env.VITEST_POOL_ID ?? 0) % PHONE_PREFIXES.length]!;
/**
 * Within a worker, each test app takes its own block of numbers from a count kept for the run (createTestApp)
 * and hands them out one after another, so no number comes up twice: drawn at random from ten million, a
 * couple of thousand sign-ins a run met the resend wait now and then.
 */
const PHONE_SPACE = 10_000_000;
const PHONE_BLOCK = 20_000;
let nextPhone = randomInt(0, PHONE_SPACE);
export const randomPhone = () => `+234${PHONE_PREFIX}${(nextPhone++ % PHONE_SPACE).toString().padStart(7, '0')}`;
/** Each test gets its own client IP, so per-IP limits in one test never affect another. */
export const randomIp = () => `10.${randomInt(0, 255)}.${randomInt(0, 255)}.${randomInt(1, 255)}`;

export interface Person {
  phone: string;
  userId: string;
  accessToken: string;
  refreshToken: string;
  headers: { Authorization: string };
  /** The private half of this phone's key, as the Secure Enclave or Keystore would hold it (A3). */
  deviceKey?: KeyObject;
  /** Their app PIN (A7). */
  pin?: string;
  /** This phone's install key (devices.device_key), which names it to the app check (MB3). */
  installKey?: string;
}

/**
 * App-check headers (MB3) from the development stand-in, which says `verdict`: a code for this install, and a
 * fake token. Production never takes them.
 */
export async function attestation(t: TestApp, installKey: string, verdict = 'trusted') {
  const { nonce } = (
    await request(t.http).post('/v1/attestation/challenge').send({ deviceKey: installKey }).expect(200)
  ).body;
  return { [ATTEST_HEADERS.nonce]: nonce as string, [ATTEST_HEADERS.token]: `fake:${verdict}` };
}

/** The app PIN test agents choose. */
export const TEST_PIN = '2580';

/**
 * Sets a phone up for money actions as the agent app does after signing in: makes a P-256 key and registers
 * its public half, then sets the app PIN if there isn't one yet (docs/security-plan.md, A3, A7).
 */
export async function secureDevice(t: TestApp, who: Person): Promise<Person> {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  await request(t.http)
    .put('/v1/devices/current/key')
    .set(who.headers)
    .send({ publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') })
    .expect(204);
  const secured: Person = { ...who, deviceKey: privateKey, pin: TEST_PIN };
  const status = (await request(t.http).get('/v1/me/security').set(who.headers).expect(200)).body;
  if (!status.hasPin) await signed(t, secured).put('/v1/me/pin').send({ pin: TEST_PIN }).expect(200);
  return secured;
}

/**
 * A money request as the agent app sends it: a single-use code from the server, signed by the phone's key
 * over the request, with the app PIN. `pin: null` leaves the PIN out; `key` signs with another key.
 */
export function signed(
  t: TestApp,
  who: Person,
  options: { pin?: string | null; key?: KeyObject; attest?: string; attestHeaders?: Record<string, string> } = {},
) {
  const call = (method: 'post' | 'put', path: string) => ({
    send: (body: object) =>
      new SignedCall(async () => {
        const { nonce } = (await request(t.http).post('/v1/devices/current/challenge').set(who.headers).expect(200))
          .body;
        const raw = JSON.stringify(body);
        const key = options.key ?? who.deviceKey;
        if (!key) throw new Error('This phone has no key: secureDevice() it first');
        const signature = sign('sha256', Buffer.from(signedPayload(nonce, method, path, raw)), {
          key,
          dsaEncoding: 'der',
        }).toString('base64');
        const pin = options.pin === undefined ? who.pin : options.pin;
        const attested =
          options.attestHeaders ?? (options.attest ? await attestation(t, who.installKey!, options.attest) : {});
        const agent = request(t.http);
        return (method === 'post' ? agent.post(path) : agent.put(path))
          .set(who.headers)
          .set(attested)
          .set(SIGNED_HEADERS.nonce, nonce)
          .set(SIGNED_HEADERS.signature, signature)
          .set(pin ? { [SIGNED_HEADERS.pin]: pin } : {})
          .set('content-type', 'application/json')
          .send(raw);
      }),
  });
  return { post: (path: string) => call('post', path), put: (path: string) => call('put', path) };
}

/** A signed request's answer, awaitable, with supertest's .expect(status) and .expect(/body/) checks. */
export class SignedCall implements PromiseLike<request.Response> {
  private result?: Promise<request.Response>;
  constructor(private readonly run: () => Promise<request.Response>) {}
  private go() {
    return (this.result ??= this.run());
  }
  expect(check: number | RegExp): SignedCall {
    return new SignedCall(async () => {
      const res = await this.go();
      const ok = typeof check === 'number' ? res.status === check : check.test(JSON.stringify(res.body));
      if (!ok) throw new Error(`expected ${String(check)}, got ${res.status} ${JSON.stringify(res.body)}`);
      return res;
    });
  }
  then<A = request.Response, B = never>(
    onfulfilled?: ((value: request.Response) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): PromiseLike<A | B> {
    return this.go().then(onfulfilled, onrejected);
  }
}

export async function signIn(
  t: TestApp,
  app: AppName,
  options: {
    phone?: string;
    firstName?: string | null;
    ip?: string;
    unapproved?: boolean;
    /** Leaves an agent's phone without its key and PIN, for tests of setting them up. */
    unsecured?: boolean;
    /** Leaves the agent without today's selfie, and a new phone still needing one, for tests of them (I8). */
    noSelfie?: boolean;
    /** Signs in on this install of the app, as another account signed in on the same phone would. */
    installKey?: string;
    /** The phone's own id, as both apps on one phone send it (docs/security-plan.md, I3, E6). */
    phoneId?: string;
  } = {},
): Promise<Person> {
  const phone = options.phone ?? randomPhone();
  const ip = options.ip ?? randomIp();
  await request(t.http).post('/v1/auth/otp/request').set('x-forwarded-for', ip).send({ phone }).expect(200);
  const code = t.messaging.lastCodeFor(phone);
  const installKey = options.installKey ?? randomUUID();
  const device = { key: installKey, platform: 'android', name: 'Test phone', phoneId: options.phoneId };
  const res = await request(t.http)
    .post('/v1/auth/otp/verify')
    .set('x-forwarded-for', ip)
    .send({ phone, code, app, device })
    .expect(200);
  const person: Person = {
    installKey,
    phone,
    userId: res.body.user.id,
    accessToken: res.body.accessToken,
    refreshToken: res.body.refreshToken,
    headers: { Authorization: `Bearer ${res.body.accessToken}` },
  };
  // Test agents are approved, as if they had finished their application, unless a test says otherwise.
  if (app === 'agent' && !options.unapproved) {
    await t.db
      .insert(agentApplications)
      .values({
        userId: person.userId,
        countryCode: 'NG',
        status: 'approved',
        decidedAt: new Date(),
        // Checked with the development provider, which keeps the face for selfie checks.
        identityProvider: 'fake',
        identityReference: `jid-${randomUUID()}`,
        identityOutcome: 'passed',
        identityCheckedAt: new Date(),
      })
      .onConflictDoNothing();
  }
  // Test agents took today's selfie on this phone, as the agent app asks, unless a test says otherwise.
  if (app === 'agent' && !options.noSelfie) {
    const [session] = await t.db
      .select({ deviceId: sessions.deviceId })
      .from(sessions)
      .where(and(eq(sessions.userId, person.userId), eq(sessions.app, 'agent'), isNull(sessions.revokedAt)));
    await t.db.update(devices).set({ selfieNeeded: false }).where(eq(devices.id, session!.deviceId));
    await t.db.insert(agentSelfieChecks).values({
      userId: person.userId,
      deviceId: session!.deviceId,
      reason: 'daily',
      provider: 'fake',
      reference: `sel-${randomUUID()}`,
      status: 'passed',
      decidedAt: new Date(),
    });
  }
  const firstName = options.firstName === undefined ? (app === 'customer' ? 'Ada' : 'Tunde') : options.firstName;
  if (firstName) await request(t.http).patch('/v1/me').set(person.headers).send({ firstName }).expect(200);
  // Test agents' phones are set up for money actions, as the agent app does at sign-in (A3, A7).
  if (app === 'agent' && !options.unsecured) return secureDevice(t, person);
  return person;
}

/** Takes a selfie check in the agent app, which the development provider passes (I8, X4). */
export async function passSelfie(t: TestApp, who: Person) {
  const started = await request(t.http).post('/v1/agent/selfie').set(who.headers).send({}).expect(200);
  const done = await request(t.http).post(`/v1/agent/selfie/${started.body.id}/finish`).set(who.headers).expect(200);
  if (done.body.status !== 'passed') throw new Error(`selfie: ${JSON.stringify(done.body)}`);
}

/** Lekki to Victoria Island, Lagos. */
export const LAGOS_STOPS = [
  { kind: 'pickup', label: 'Shop', address: 'Admiralty Way, Lekki Phase 1, Lagos', lat: 6.4474, lng: 3.4723 },
  { kind: 'dropoff', label: 'Home', address: 'Adeola Odeku St, Victoria Island, Lagos', lat: 6.4311, lng: 3.4158 },
];

export function errandBody(overrides: Record<string, unknown> = {}) {
  return {
    categoryKey: 'parcel',
    stateCode: 'LA',
    description: 'Pick up a parcel from the front desk',
    feeKobo: 250_000,
    stops: LAGOS_STOPS,
    payWith: 'card',
    ...overrides,
  };
}

/**
 * Sends an errand. An urgent one's first offer waits for its state's batch (docs/matching.md, M5), which is run
 * here as if its moment had come, so tests about something else see the offer at once; `batch: 'leave'` leaves it
 * waiting, for tests of batching.
 */
export async function createErrand(
  t: TestApp,
  customer: Person,
  overrides: Record<string, unknown> = {},
  options: { batch?: 'run' | 'leave' } = {},
) {
  const res = await request(t.http).post('/v1/errands').set(customer.headers).send(errandBody(overrides)).expect(201);
  if (overrides.urgent && options.batch !== 'leave') await t.timers.fireWhere((job) => job.event === 'offer_batch');
  return res.body as { id: string; status: string; version: number; buy: boolean; allowedEvents: string[] };
}

/** The agent's phone reports a position: the errand's drop-off, unless another place is given. */
export async function atDropoff(t: TestApp, agent: Person, errandId: string, at?: { lat: number; lng: number }) {
  const [stop] = await t.db
    .select({ lat: errandStops.lat, lng: errandStops.lng })
    .from(errandStops)
    .where(and(eq(errandStops.errandId, errandId), eq(errandStops.kind, 'dropoff')));
  await request(t.http)
    .put('/v1/agent/presence')
    .set(agent.headers)
    .send(at ?? { lat: stop!.lat, lng: stop!.lng })
    .expect(200);
}

/** The agent has waited at the drop-off as long as the settings ask before a photo may be sent. */
export async function waitedAtDropoff(t: TestApp, errandId: string) {
  await t.db
    .update(errands)
    .set({ deliveredAt: new Date(Date.now() - 24 * 3_600_000) })
    .where(eq(errands.id, errandId));
}

/**
 * The agent is online at the errand's pickup, as their phone reported a moment ago, written straight to the
 * table. Returns a way to put back what was there, so a test's own reports aren't measured from the pickup
 * and taken for a GPS jump.
 */
export async function onlineAtPickup(t: TestApp, agent: Person, errandId: string) {
  const [pickup] = await t.db
    .select({ lat: errandStops.lat, lng: errandStops.lng, countryCode: errands.countryCode })
    .from(errandStops)
    .innerJoin(errands, eq(errands.id, errandStops.errandId))
    .where(and(eq(errandStops.errandId, errandId), eq(errandStops.seq, 0)));
  const [before] = await t.db
    .select({
      countryCode: agentPresence.countryCode,
      online: agentPresence.online,
      lat: agentPresence.lat,
      lng: agentPresence.lng,
      accuracy: agentPresence.accuracy,
      fixedAt: agentPresence.fixedAt,
      locatedAt: agentPresence.locatedAt,
      mocked: agentPresence.mocked,
    })
    .from(agentPresence)
    .where(eq(agentPresence.userId, agent.userId));
  const at = (lat: number | null, lng: number | null) =>
    lat === null || lng === null ? null : sql`ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
  if (pickup) {
    const now = new Date();
    const place = {
      countryCode: pickup.countryCode,
      online: true,
      lat: pickup.lat,
      lng: pickup.lng,
      location: at(pickup.lat, pickup.lng),
      locatedAt: now,
      accuracy: null,
      fixedAt: null,
      mocked: false,
      updatedAt: now,
    };
    await t.db
      .insert(agentPresence)
      .values({ userId: agent.userId, ...place })
      .onConflictDoUpdate({ target: agentPresence.userId, set: place });
  }
  return async () => {
    if (!before) {
      await t.db.delete(agentPresence).where(eq(agentPresence.userId, agent.userId));
      return;
    }
    await t.db
      .update(agentPresence)
      .set({ ...before, location: at(before.lat, before.lng), updatedAt: new Date() })
      .where(eq(agentPresence.userId, agent.userId));
  };
}

/**
 * The agent holds the open offer for an urgent errand, as if it had been offered to them (docs/matching.md, M6),
 * for tests about something else: any other open offer for the errand or the agent is withdrawn first.
 */
export async function offerTo(t: TestApp, agent: Person, errandId: string) {
  const [errand] = await t.db
    .select({ urgent: errands.urgent, feeKobo: errands.feeKobo, countryCode: errands.countryCode })
    .from(errands)
    .where(eq(errands.id, errandId));
  if (!errand?.urgent) return;
  await t.db
    .update(errandOffers)
    .set({ status: 'withdrawn' })
    .where(
      and(
        eq(errandOffers.status, 'open'),
        sql`(${errandOffers.errandId} = ${errandId} or ${errandOffers.agentId} = ${agent.userId})`,
      ),
    );
  const now = new Date();
  await t.db.insert(errandOffers).values({
    errandId,
    agentId: agent.userId,
    countryCode: errand.countryCode,
    feeKobo: errand.feeKobo,
    rank: 1,
    score: 1,
    parts: {},
    travelSeconds: 60,
    travelEstimated: true,
    straightMeters: 100,
    offeredAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
  });
}

/**
 * Sends an errand event. As an agent's phone would, it is online at the pickup to accept (and is back as the
 * test had it after), holds the offer for an urgent errand, reports the drop-off position before the hand-off
 * steps, and sends a photo only after the wait: tests of those rules call the API themselves.
 */
export async function act(
  t: TestApp,
  person: Person,
  errandId: string,
  event: string,
  data: Record<string, unknown> = {},
  status = 200,
) {
  const putBack = event === 'accept' ? await onlineAtPickup(t, person, errandId) : null;
  if (event === 'accept') await offerTo(t, person, errandId);
  if (['mark_delivered', 'confirm_pin', 'send_dropoff_photo'].includes(event)) await atDropoff(t, person, errandId);
  if (event === 'send_dropoff_photo') await waitedAtDropoff(t, errandId);
  const res = await request(t.http).post(`/v1/errands/${errandId}/events`).set(person.headers).send({ event, data });
  await putBack?.();
  if (res.status !== status) {
    throw new Error(`${event}: expected ${status}, got ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body;
}

/** Delivers a signed provider webhook to the API, as Paystack would. */
export function deliverWebhook(t: TestApp, hook: { body: Buffer; signature: string }) {
  return request(t.http)
    .post(`/v1/webhooks/${t.payments.name}`)
    .set('content-type', 'application/json')
    .set('x-paystack-signature', hook.signature)
    .send(hook.body.toString());
}

/** Saves a card for a customer the real way: the small check on the provider's page, paid and confirmed. */
export async function savedCard(t: TestApp, person: Person, card: Parameters<TestApp['payments']['payCard']>[1] = {}) {
  const started = await request(t.http)
    .post('/v1/payment-methods/cards')
    .set(person.headers)
    .send({ returnTo: 'jiffo://payment-done' })
    .expect(201);
  await deliverWebhook(t, t.payments.payCard(started.body.reference, card)).expect(200);
  const done = await request(t.http)
    .post('/v1/payment-methods/cards/confirm')
    .set(person.headers)
    .send({ reference: started.body.reference })
    .expect(200);
  if (done.body.status !== 'saved') throw new Error(`Card not saved: ${JSON.stringify(done.body)}`);
  return done.body.card as { id: string; last4: string; isDefault: boolean };
}

export async function balanceOf(t: TestApp, person: Person) {
  return (await request(t.http).get('/v1/wallet').set(person.headers).expect(200)).body;
}

/**
 * Where an errand's money is, read straight from the database and the ledger. `app` is called on each read, so
 * these can be set up in a describe block before the app has started.
 */
export function moneyProbes(app: () => TestApp) {
  return {
    /** Sum of every posting: zero when the ledger balances. */
    trialBalance: () => app().app.get(WalletService).trialBalance(),
    paymentsFor: (errandId: string) =>
      app().db.select().from(payments).where(eq(payments.errandId, errandId)).orderBy(payments.createdAt),
    refundsFor: async (errandId: string) =>
      (
        await app()
          .db.select({ refund: refunds, reference: payments.reference })
          .from(refunds)
          .innerJoin(payments, eq(payments.id, refunds.paymentId))
          .where(eq(payments.errandId, errandId))
      ).map((r) => ({ ...r.refund, reference: r.reference })),
    /** Paid toward the errand and not in escrow or given back. */
    paidFor: (errandId: string) =>
      app().app.get(LedgerService).balance(app().db, { type: 'errand_paid', ownerId: errandId }, 'NG'),
    /** In the errand's escrows: the fee with its service fee, and locked item money. */
    heldFor: (errandId: string) => app().app.get(WalletService).heldFor(errandId, 'NG'),
    /** What a journal did to each account, + for debits and - for credits. */
    journal: async (key: string) => {
      const rows = await app()
        .db.select({ type: ledgerAccounts.type, amount: postings.amount })
        .from(postings)
        .innerJoin(journalEntries, eq(journalEntries.id, postings.journalId))
        .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, postings.accountId))
        .where(eq(journalEntries.key, key));
      return Object.fromEntries(rows.map((r) => [r.type, Number(r.amount)]));
    },
  };
}

/** A real, tiny JPEG: the server opens every photo it is sent (docs/security-plan.md, C1). */
let jpeg: Promise<Buffer> | undefined;
const smallJpeg = () =>
  (jpeg ??= sharp({ create: { width: 8, height: 8, channels: 3, background: '#888' } })
    .jpeg()
    .toBuffer());

/** Uploads a small photo for an errand the way the apps do, and returns its key for an event or message. */
export async function photo(
  t: TestApp,
  person: Person,
  errandId: string,
  purpose: 'receipt' | 'item_photo' | 'dropoff_photo' | 'chat_photo',
) {
  const bytes = await smallJpeg();
  const res = await request(t.http)
    .post('/v1/uploads')
    .set(person.headers)
    .send({ errandId, purpose, contentType: 'image/jpeg', size: bytes.length })
    .expect(201);
  const url = new URL(res.body.upload.url);
  await request(t.http)
    .put(url.pathname + url.search)
    .set('content-type', 'image/jpeg')
    .send(bytes)
    .expect(200);
  return res.body.key as string;
}

/** A staff member's own phone number: unlike randomPhone, never one a test's app user has. */
export const staffPhone = () => `+234909${randomInt(0, 10_000_000).toString().padStart(7, '0')}`;

/**
 * A signed-in admin of the given role, made directly in the database (the sign-in itself is tested in
 * admin.e2e). Their phone links them to their own app account (D3): by default one nobody in the apps has.
 */
export async function adminAs(t: TestApp, role: AdminRole, options: { phone?: string | null } = {}) {
  const [admin] = await t.db
    .insert(admins)
    .values({
      email: `${randomUUID()}@jiffoapp.com`,
      name: `Test ${role}`,
      phone: options.phone === undefined ? staffPhone() : options.phone,
      role,
      status: 'active',
      totpEnabledAt: new Date(),
      // A teammate who has signed in counts as someone who can approve (admin/approvals.service.ts).
      lastSignInAt: new Date(),
    })
    .returning({ id: admins.id, name: admins.name });
  // A role that signs in with a passkey has one (its sign-in is tested in admin.e2e).
  if (needsPasskey(role)) {
    await t.db.insert(adminPasskeys).values({
      adminId: admin!.id,
      credentialId: randomUUID(),
      publicKey: 'test',
      name: 'Test passkey',
    });
  }
  const token = randomUUID();
  await t.db
    .insert(adminSessions)
    .values({ adminId: admin!.id, tokenHash: sha256(token), expiresAt: new Date(Date.now() + 3_600_000) });
  // Every change needs a reason (docs/security-plan.md, D7); tests give one with every request, and
  // admin-audit.e2e checks that a change without one is refused.
  return {
    id: admin!.id,
    name: admin!.name,
    headers: { Authorization: `Bearer ${token}`, [REASON_HEADER]: 'For a test' },
  };
}

/**
 * A change that needs a second admin (wallet adjustments, settings, provider switches and so on), done as
 * the panel does it: one admin of the role asks, another of the same role approves. The answer is the
 * approval's, which carries the change's own result. A change that ran at once, or was refused, is
 * returned as it was answered.
 */
export async function approved(
  t: TestApp,
  role: AdminRole,
  ask: (headers: { Authorization: string }) => request.Test,
): Promise<request.Response> {
  const asker = await adminAs(t, role);
  const approver = await adminAs(t, role);
  const asked = await ask(asker.headers);
  if (asked.status !== 202) return asked;
  return request(t.http)
    .post(`/v1/admin/approvals/${asked.body.approval.id}/approve`)
    .set(approver.headers)
    .send({ note: 'Checked' });
}

/** Switches which provider a service uses, as owners do in the panel: asked by one, approved by another. */
export async function switchProvider(t: TestApp, category: string, provider: string | null): Promise<request.Response> {
  const res = await approved(t, 'owner', (h) =>
    request(t.http).post(`/v1/admin/providers/${category}/active`).set(h).send({ provider }),
  );
  if (res.status !== 200) throw new Error(`switching ${category}: ${res.status} ${JSON.stringify(res.body)}`);
  return res;
}

let serial = 0;
/**
 * Digits no other call in the run gets: the time to the millisecond and a counter. Test files run one after
 * another, so they never share a millisecond.
 */
export const uniqueDigits = (length: number) => {
  serial = (serial + 1) % 100;
  const stamp = String(Date.now() % 10 ** (length - 2)).padStart(length - 2, '0');
  return `${stamp}${String(serial).padStart(2, '0')}`;
};

/** A NIN nobody else in the run has, ending in the given digits; the fake provider decides by the ending. */
export const uniqueNin = (ending = '4567') => `${uniqueDigits(7)}${ending}`;

/**
 * Fills in every step of an agent's application, short of sending it: basics, identity, address, a payout
 * account, preferences and the terms. The agent's name must be Tunde Bakare, as the fake provider's record is.
 * `identity: false` leaves the identity step out, as in a country whose settings have the agent ID check off.
 */
export async function completeApplication(
  t: TestApp,
  agent: Person,
  nin = uniqueNin(),
  options: { identity?: boolean } = {},
) {
  const call = (method: 'post' | 'put' | 'patch', path: string, body: Record<string, unknown> = {}) =>
    request(t.http)[method](`/v1/agent/application${path}`).set(agent.headers).send(body);
  await call('patch', '', { stateCode: 'LA', area: 'Lekki' }).expect(200);
  if (options.identity !== false) await checkAgentId(t, agent, nin);
  await call('put', '/address', {
    address: '14 Fola Osibo Road, Lekki Phase 1',
    emergency: { name: 'Ngozi Bakare', phone: '+2348034471902', relationship: 'Sibling' },
  }).expect(200);
  const accountNumber = `0${uniqueDigits(9)}`;
  t.payments.accounts.set(`058:${accountNumber}`, 'TUNDE BAKARE');
  await signed(t, agent).put('/v1/payout-account').send({ bankCode: '058', accountNumber }).expect(200);
  await request(t.http).patch('/v1/agent/profile').set(agent.headers).send({ takesPurchases: true }).expect(200);
  await call('post', '/terms', { accepted: true }).expect(200);
  return nin;
}

/** The identity step of an agent's application, as the app runs it with the development provider. */
export async function checkAgentId(t: TestApp, agent: Person, nin = uniqueNin()) {
  const call = (path: string, body: Record<string, unknown> = {}) =>
    request(t.http).post(`/v1/agent/application${path}`).set(agent.headers).send(body);
  const started = await call('/identity', { nin, bvn: '22212345678', consent: true }).expect(200);
  // The app hands this to the provider's SDK.
  if (started.body.provider !== 'fake' || typeof started.body.sdkToken !== 'string') {
    throw new Error(`identity start: ${JSON.stringify(started.body)}`);
  }
  await call('/identity/finish').expect(200);
  return nin;
}

/**
 * A nightly check in a test sees the whole run's ledger but only this file's fake provider, so it reports a
 * shortfall that would pause instant withdrawals for the files after it. Tests that run one clear it after.
 */
export async function clearReconciliationPauses(t: TestApp) {
  await t.db.execute(
    sql`update reconciliation_runs set cleared_at = now(), clear_note = 'test' where cleared_at is null`,
  );
}

/** An approved agent with a payout account in their own name and money to withdraw, given by an adjustment. */
export async function agentWithMoney(t: TestApp, amountKobo = 1_000_000) {
  const agent = await signIn(t, 'agent', { firstName: 'Tunde' });
  await request(t.http).patch('/v1/me').set(agent.headers).send({ lastName: 'Bakare' }).expect(200);
  const accountNumber = `0${uniqueDigits(9)}`;
  t.payments.accounts.set(`058:${accountNumber}`, 'TUNDE BAKARE');
  await signed(t, agent).put('/v1/payout-account').send({ bankCode: '058', accountNumber }).expect(200);
  const done = await approved(t, 'finance', (headers) =>
    request(t.http).post('/v1/admin/money/adjustments').set(headers).send({
      personId: agent.userId,
      account: 'agent_available',
      direction: 'credit',
      amountKobo,
      note: 'Test earnings to withdraw',
      requestId: randomUUID(),
    }),
  );
  if (done.status !== 200) throw new Error(`adjustment: ${done.status} ${JSON.stringify(done.body)}`);
  return agent;
}

/**
 * Asks the board about a spot, as the agent app does: its phone reports being there first, as the board
 * answers only around where the agent is. Awaited, or with .expect(status), like a supertest request.
 */
type BoardResponse = Awaited<ReturnType<ReturnType<typeof request>['get']>>;
interface BoardCall extends PromiseLike<BoardResponse> {
  expect(status: number): Promise<BoardResponse>;
}

export function boardRequest(t: TestApp, agent: Person, query = 'lat=6.4480&lng=3.4700&radiusKm=5'): BoardCall {
  const params = new URLSearchParams(query);
  const there = async () => {
    await request(t.http)
      .put('/v1/agent/presence')
      .set(agent.headers)
      .send({ online: true, lat: Number(params.get('lat')), lng: Number(params.get('lng')) });
  };
  const ask = () => request(t.http).get(`/v1/errands/board?${query}`).set(agent.headers);
  const run = async (): Promise<BoardResponse> => {
    await there();
    return ask();
  };
  return {
    expect: async (status: number) => {
      await there();
      return ask().expect(status);
    },
    then(onDone, onError) {
      return run().then(onDone, onError);
    },
  };
}
