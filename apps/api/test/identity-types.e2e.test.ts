import { createHmac, hkdfSync } from 'node:crypto';
import { and, eq, gt } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SmileIdIdentityAdapter } from '../src/adapters/identity-providers';
import type { IdType } from '@jiffo/shared';
import { agentApplications, providerSettings, settingsVersions } from '../src/db/schema';
import { ProvidersService } from '../src/providers/providers.service';
import { APP_CONFIG, type AppConfig } from '../src/config/app-config';
import { adminAs, createTestApp, signIn, type TestApp, approved, switchProvider } from './helpers';

/** An ID number that is new on every run, ending in the fake provider's code for the path wanted. */
const unique = (prefix: string, length: number, ending = '4567') =>
  `${prefix}${String(Date.now())
    .slice(-(length - prefix.length - 4))
    .padStart(length - prefix.length - 4, '0')}${ending}`;

describe('identity checks: ID types', () => {
  let t: TestApp;
  let owner: Awaited<ReturnType<typeof adminAs>>;
  let original: { version: number; settings: { identity: Record<string, unknown> } };

  beforeAll(async () => {
    t = await createTestApp();
    owner = await adminAs(t, 'owner');
    original = (await request(t.http).get('/v1/admin/settings?country=NG').set(owner.headers).expect(200)).body;
  });
  afterAll(async () => {
    await t.db
      .delete(settingsVersions)
      .where(and(eq(settingsVersions.countryCode, 'NG'), gt(settingsVersions.version, original.version)));
    await t.db.delete(providerSettings);
    await t.app.get(ProvidersService).reload();
    await t.close();
  });

  /** Saves the identity settings with these changes, as admin does in the panel. */
  async function identitySettings(changes: Record<string, unknown>) {
    const now = (await request(t.http).get('/v1/admin/settings?country=NG').set(owner.headers).expect(200)).body;
    const settings = structuredClone(now.settings);
    Object.assign(settings.identity, changes);
    expect(
      (
        await approved(t, 'owner', (h) =>
          request(t.http)
            .post('/v1/admin/settings?country=NG')
            .set(h)
            .send({ basedOn: now.version, settings, note: 'ID types for a test' }),
        )
      ).status,
    ).toBe(200);
  }

  it('offers agents the IDs admin accepts, with their BVN checked alongside', async () => {
    await identitySettings({ agentIdTypes: ['nin', 'drivers_licence'], requireBvnForAgents: true });
    const agent = await signIn(t, 'agent', { unapproved: true });
    await request(t.http).patch('/v1/me').set(agent.headers).send({ lastName: 'Bakare' }).expect(200);
    const view = (await request(t.http).get('/v1/agent/application').set(agent.headers).expect(200)).body;
    expect(view).toMatchObject({ withBvn: true, idTypes: [{ key: 'nin' }, { key: 'drivers_licence' }] });
    const begin = (body: object) =>
      request(t.http)
        .post('/v1/agent/application/identity')
        .set(agent.headers)
        .send({ consent: true, ...body });
    await begin({ idType: 'passport', idNumber: 'A12345678' })
      .expect(400)
      .expect(/invalid_id_type/);
    await begin({ idType: 'drivers_licence', idNumber: 'LAG12345AA12' })
      .expect(400)
      .expect(/invalid_bvn/);
    await begin({ idType: 'drivers_licence', idNumber: unique('LAG', 12), bvn: '22212345678' }).expect(200);
    // Admin stops accepting licences while the check runs: it was on offer when it started, so it stands.
    await identitySettings({ agentIdTypes: ['nin', 'bvn'], requireBvnForAgents: true });
    const done = await request(t.http).post('/v1/agent/application/identity/finish').set(agent.headers).expect(200);
    expect(done.body.status).toBe('done');
    expect(done.body.checks.map((c: { key: string }) => c.key)).toEqual(['drivers_licence', 'bvn', 'selfie']);
    const [row] = await t.db.select().from(agentApplications).where(eq(agentApplications.userId, agent.userId));
    expect(row).toMatchObject({ identityIdType: 'drivers_licence', identityWithBvn: true, identityOutcome: 'passed' });
    // The app reads how the check was started, which stays even if admin changes the settings after.
    const after = (await request(t.http).get('/v1/agent/application').set(agent.headers).expect(200)).body;
    expect(after).toMatchObject({
      identityIdType: 'drivers_licence',
      identityWithBvn: true,
      identityStartedFlow: 'numbers',
    });

    // The BVN as the ID itself: checked once, not twice.
    const second = await signIn(t, 'agent', { unapproved: true });
    await request(t.http).patch('/v1/me').set(second.headers).send({ lastName: 'Bakare' }).expect(200);
    await identitySettings({ agentIdTypes: ['bvn'], requireBvnForAgents: true });
    await request(t.http)
      .post('/v1/agent/application/identity')
      .set(second.headers)
      .send({ consent: true, idType: 'bvn', idNumber: unique('2', 11) })
      .expect(200);
    const bvnOnly = await request(t.http).post('/v1/agent/application/identity/finish').set(second.headers).expect(200);
    expect(bvnOnly.body.checks.map((c: { key: string }) => c.key)).toEqual(['bvn', 'selfie']);
    await identitySettings({ agentIdTypes: ['nin', 'bvn'], requireBvnForAgents: true });
  });

  it('refuses settings that leave agents no ID the provider checks', async () => {
    const save = async (changes: Record<string, unknown>) => {
      const now = (await request(t.http).get('/v1/admin/settings?country=NG').set(owner.headers).expect(200)).body;
      const settings = structuredClone(now.settings);
      Object.assign(settings.identity, changes);
      return approved(t, 'owner', (h) =>
        request(t.http)
          .post('/v1/admin/settings?country=NG')
          .set(h)
          .send({ basedOn: now.version, settings, note: 'Trying ID settings' }),
      );
    };
    // A provider that doesn't check the BVN (the stand-in, made to check only the NIN and a licence): agents
    // left with only the BVN couldn't verify.
    const stand = t.app.get(ProvidersService).current('identity') as { idTypes: readonly IdType[] };
    const all = stand.idTypes;
    stand.idTypes = ['nin', 'drivers_licence'];
    try {
      const none = await save({ agentIdTypes: ['bvn'], requireBvnForAgents: false });
      expect(none.status).toBe(400);
      expect(none.body.error.issues[0]).toMatchObject({ path: 'identity.agentIdTypes' });
      expect(none.body.error.issues[0].message).toMatch(/The identity provider in use checks NIN slip or card/);
    } finally {
      stand.idTypes = all;
    }
  });

  it('still knows NINs fingerprinted before other IDs, so a second account on one is caught', async () => {
    const config = t.app.get<AppConfig>(APP_CONFIG);
    const key = Buffer.from(
      hkdfSync('sha256', Buffer.from(config.PIN_KEY, 'hex'), Buffer.alloc(0), 'jiffo nin fingerprint', 32),
    );
    const nin = unique('7', 11);
    const earlier = await signIn(t, 'agent');
    await t.db
      .update(agentApplications)
      .set({ idFingerprint: createHmac('sha256', key).update(nin).digest('hex') })
      .where(eq(agentApplications.userId, earlier.userId));
    const agent = await signIn(t, 'agent', { unapproved: true });
    await request(t.http).patch('/v1/me').set(agent.headers).send({ lastName: 'Bakare' }).expect(200);
    // An earlier version of the app: the NIN alone, no ID type.
    await request(t.http)
      .post('/v1/agent/application/identity')
      .set(agent.headers)
      .send({ consent: true, nin, bvn: '22212345678' })
      .expect(200);
    const done = await request(t.http).post('/v1/agent/application/identity/finish').set(agent.headers).expect(200);
    expect(done.body.checks).toContainEqual(expect.objectContaining({ key: 'duplicate', outcome: 'review' }));
  });

  it("with Smile ID, which can't check a BVN alongside, agents verify with their BVN, and results come home", async () => {
    const panel = (method: 'put' | 'post', path: string) =>
      request(t.http)[method](`/v1/admin/providers${path}`).set(owner.headers);
    await panel('put', '/identity/smileid')
      .send({
        config: { partnerId: '1234', privacyPolicyUrl: 'https://jiffo.test/privacy', mode: 'sandbox' },
        secrets: { apiKey: 'smile-key' },
      })
      .expect(200);
    vi.spyOn(SmileIdIdentityAdapter.prototype, 'check').mockResolvedValue('Connected');
    await panel('post', '/identity/smileid/test').expect(200);
    await switchProvider(t, 'identity', 'smileid');

    // Admin accepts only the NIN from agents, but requires their BVN: with Smile ID the BVN is the ID.
    await identitySettings({ agentIdTypes: ['nin'], requireBvnForAgents: true });
    const agent = await signIn(t, 'agent', { unapproved: true });
    await request(t.http).patch('/v1/me').set(agent.headers).send({ lastName: 'Bakare' }).expect(200);
    const view = (await request(t.http).get('/v1/agent/application').set(agent.headers).expect(200)).body;
    expect(view).toMatchObject({ provider: 'Smile ID', identityFlow: 'hosted', idTypes: [{ key: 'bvn' }] });

    const link = vi
      .spyOn(SmileIdIdentityAdapter.prototype, 'startIdentity')
      .mockImplementation(async ({ reference }) => ({ reference, url: `https://links.smile.test/${reference}` }));

    // The agent's app of before sends no ID type: the only one on offer, the BVN, is meant.
    const agentStart = await request(t.http)
      .post('/v1/agent/application/identity')
      .set(agent.headers)
      .send({ consent: true })
      .expect(200);
    const agentRef = String(agentStart.body.url).split('/').pop()!;
    expect(link.mock.calls.at(-1)![0].request).toEqual({ idType: 'bvn', withBvn: true });
    expect(agentRef).toMatch(/^jid-/);
    vi.spyOn(
      SmileIdIdentityAdapter.prototype as unknown as { jobStatus: () => Promise<object> },
      'jobStatus',
    ).mockResolvedValue({ status: 'clear', user_id: agentRef });
    const at = new Date().toISOString();
    await request(t.http)
      .post('/v1/webhooks/identity/smileid')
      .set('content-type', 'application/json')
      .set('response-timestamp', at)
      .set('response-signature', createHmac('sha256', 'smile-key').update(`${at}1234sid_request`).digest('base64'))
      .set('smileid-job-id', 'job_10')
      .send(
        JSON.stringify({
          partner_params: { user_id: agentRef },
          id_fields: { full_name: 'Tunde Bakare', date_of_birth: '1990-01-02', id_number: unique('2', 11) },
        }),
      )
      .expect(200);
    const [app] = await t.db.select().from(agentApplications).where(eq(agentApplications.userId, agent.userId));
    // A BVN the rule made the ID isn't flagged as an ID admin doesn't accept.
    expect(app).toMatchObject({ identityIdType: 'bvn', identityOutcome: 'passed' });
    expect(app!.checks.map((c) => c.key)).toEqual(['bvn', 'selfie']);
    await identitySettings({ agentIdTypes: ['nin', 'bvn'], requireBvnForAgents: true });
    await switchProvider(t, 'identity', null);
  });
});
