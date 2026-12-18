import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AdminContext } from '../src/admin/admin.types';
import { StaffOversightService } from '../src/admin/staff-oversight.service';
import { CountriesService } from '../src/countries/countries.service';
import { alerts } from '../src/db/schema';
import { adminAs, createTestApp, savedCard, signIn, type TestApp } from './helpers';

type Admin = Awaited<ReturnType<typeof adminAs>>;
interface StaffAlert {
  id: string;
  kind: string;
  message: string;
  data: { adminId?: string; count?: number };
  resolvedAt: string | null;
}

/**
 * Alerts about staff (docs/security-plan.md, D8): unusual ID reveals, adjustments to an account linked to
 * a staff member, and money actions out of hours. Owners see them; finance's alerts don't include them.
 */
describe('alerts about staff', () => {
  let t: TestApp;
  let owner: Admin;
  let finance: Admin;
  beforeAll(async () => {
    t = await createTestApp();
    [owner, finance] = await Promise.all([adminAs(t, 'owner'), adminAs(t, 'finance')]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(() => t.close());

  /** Settings, Security as a test needs them, over what is saved. */
  const security = (over: Record<string, unknown>) => {
    const countries = t.app.get(CountriesService);
    const real = countries.currentSettingsIfAny.bind(countries);
    vi.spyOn(countries, 'currentSettingsIfAny').mockImplementation(async (code, db) => {
      const saved = await real(code, db);
      return saved && { ...saved, settings: { ...saved.settings, security: { ...saved.settings.security, ...over } } };
    });
  };
  /**
   * Working hours that leave out the hour it is now in Lagos and the next, so whatever happens during the test
   * is out of hours even if it runs across the hour.
   */
  const outOfHoursNow = () => {
    const hour = Number(
      new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', hourCycle: 'h23' }).format(),
    );
    return hour <= 10 ? { staffHoursStart: hour + 2, staffHoursEnd: 24 } : { staffHoursStart: 1, staffHoursEnd: hour };
  };
  const allDay = { staffHoursStart: 0, staffHoursEnd: 24 };
  const staffAlerts = async (who: Admin = owner) =>
    (await request(t.http).get('/v1/admin/staff-alerts?country=NG').set(who.headers).expect(200)).body
      .alerts as StaffAlert[];
  const about = async (admin: Admin, kind: string) =>
    (await staffAlerts()).filter((a) => a.kind === kind && a.data.adminId === admin.id);
  /** An adjustment one admin asks for and another approves, as finance makes them. */
  const adjust = async (who: Admin, personId: string) => {
    const asked = await request(t.http).post('/v1/admin/money/adjustments').set(who.headers).send({
      requestId: randomUUID(),
      note: 'Goodwill for a late delivery',
      personId,
      account: 'customer_wallet',
      direction: 'credit',
      amountKobo: 10_000,
    });
    expect(asked.status).toBe(202);
    await request(t.http)
      .post(`/v1/admin/approvals/${asked.body.approval.id}/approve`)
      .set(owner.headers)
      .send({})
      .expect(200);
  };
  const reveal = async (who: Admin) => {
    // An agent: only agents have details to reveal, as customers don't check their ID.
    const person = await signIn(t, 'agent');
    return request(t.http)
      .post(`/v1/admin/people/${person.userId}/reveal`)
      .set(who.headers)
      .send({ note: 'Checking the ID against the selfie' });
  };

  it('raises one for a staff member revealing many people in a day, and at the limit', async () => {
    security({ ...allDay, idRevealAlertAt: 2, dailyIdReveals: 3 });
    const verification = await adminAs(t, 'verification');
    await reveal(verification).then((r) => expect(r.status).toBe(200));
    expect(await about(verification, 'unusual_id_reveals')).toEqual([]);
    await reveal(verification).then((r) => expect(r.status).toBe(200));
    const [raised] = await about(verification, 'unusual_id_reveals');
    expect(raised).toMatchObject({ data: { count: 2 }, resolvedAt: null });
    await reveal(verification).then((r) => expect(r.status).toBe(200));
    // Refused at the limit: still one alert, saying so.
    await reveal(verification).then((r) => expect(r.status).toBe(429));
    const after = await about(verification, 'unusual_id_reveals');
    expect(after).toHaveLength(1);
    expect(after[0]!.message).toMatch(/limit/);
  });

  it('raises one for an ID reveal out of hours', async () => {
    security({ ...outOfHoursNow(), idRevealAlertAt: 50 });
    const verification = await adminAs(t, 'verification');
    await reveal(verification).then((r) => expect(r.status).toBe(200));
    expect(await about(verification, 'unusual_id_reveals')).toHaveLength(1);
  });

  it('raises one for an adjustment to an app account linked to a staff member', async () => {
    security(allDay);
    const customer = await signIn(t, 'customer');
    await savedCard(t, customer);
    // Someone on the team uses Jiffo with this phone.
    const teammate = await adminAs(t, 'support', { phone: customer.phone });
    await adjust(finance, customer.userId);
    const raised = (await staffAlerts()).filter((a) => a.kind === 'staff_account_adjustment');
    expect(raised.some((a) => a.message.includes(teammate.name))).toBe(true);
    // An ordinary customer's adjustment raises none.
    const other = await signIn(t, 'customer');
    const before = (await staffAlerts()).filter((a) => a.kind === 'staff_account_adjustment').length;
    await adjust(finance, other.userId);
    expect((await staffAlerts()).filter((a) => a.kind === 'staff_account_adjustment').length).toBe(before);
  });

  it('raises one for money actions out of hours, one a day for each staff member, counting them', async () => {
    security(outOfHoursNow());
    const asker = await adminAs(t, 'finance');
    const a = await signIn(t, 'customer');
    const b = await signIn(t, 'customer');
    await adjust(asker, a.userId);
    await adjust(asker, b.userId);
    const [raised] = await about(asker, 'out_of_hours_money');
    expect(raised!.data.count).toBeGreaterThanOrEqual(2);
    expect((await about(asker, 'out_of_hours_money')).length).toBe(1);
  });

  it('raises none for money actions in working hours', async () => {
    security(allDay);
    const asker = await adminAs(t, 'finance');
    await adjust(asker, (await signIn(t, 'customer')).userId);
    expect(await about(asker, 'out_of_hours_money')).toEqual([]);
  });

  it('keeps them for owners: not in finance alerts, and nobody closes one about themselves', async () => {
    security({ ...allDay, idRevealAlertAt: 1 });
    const verification = await adminAs(t, 'verification');
    await reveal(verification).then((r) => expect(r.status).toBe(200));
    const [raised] = await about(verification, 'unusual_id_reveals');
    const money = (await request(t.http).get('/v1/admin/alerts?country=NG').set(finance.headers).expect(200)).body;
    expect(JSON.stringify(money)).not.toContain(raised!.id);
    await request(t.http).get('/v1/admin/staff-alerts?country=NG').set(finance.headers).expect(403);
    expect(
      (
        await request(t.http)
          .post(`/v1/admin/alerts/${raised!.id}/resolve`)
          .set(finance.headers)
          .send({ note: 'Clearing the list' })
      ).status,
    ).toBe(409);
    await request(t.http)
      .post(`/v1/admin/staff-alerts/${raised!.id}/resolve`)
      .set(owner.headers)
      .send({ note: 'Asked them: a batch of agent applications' })
      .expect(200);
    // Read where it is kept: the list shows open alerts first, and the suite's other tests can raise more than
    // it shows (after staff hours, every money action raises one).
    const [kept] = await t.db.select({ resolvedAt: alerts.resolvedAt }).from(alerts).where(eq(alerts.id, raised!.id));
    expect(kept!.resolvedAt).toBeInstanceOf(Date);
  });

  it("doesn't let an owner close one about themselves", async () => {
    security({ ...allDay, idRevealAlertAt: 1 });
    const own = await adminAs(t, 'owner');
    await reveal(own).then((r) => expect(r.status).toBe(200));
    const [raised] = await about(own, 'unusual_id_reveals');
    const res = await request(t.http)
      .post(`/v1/admin/staff-alerts/${raised!.id}/resolve`)
      .set(own.headers)
      .send({ note: 'It was me, all fine' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('own_alert');
  });

  it('counts an approved change against whoever approved it out of hours, not the asker as well', async () => {
    const asker = await adminAs(t, 'finance');
    security(allDay);
    const asked = await request(t.http)
      .post('/v1/admin/money/adjustments')
      .set(asker.headers)
      .send({
        requestId: randomUUID(),
        note: 'Goodwill for a late delivery',
        personId: (await signIn(t, 'customer')).userId,
        account: 'customer_wallet',
        direction: 'credit',
        amountKobo: 10_000,
      });
    expect(asked.status).toBe(202);
    vi.restoreAllMocks();
    security(outOfHoursNow());
    const approver = await adminAs(t, 'owner');
    await request(t.http)
      .post(`/v1/admin/approvals/${asked.body.approval.id}/approve`)
      .set(approver.headers)
      .send({})
      .expect(200);
    expect(await about(asker, 'out_of_hours_money')).toEqual([]);
    const [theirs] = await about(approver, 'out_of_hours_money');
    expect(theirs!.data.count).toBe(1);
  });

  it('counts deciding a payout account out of hours as a money action', async () => {
    security(outOfHoursNow());
    const decider = await adminAs(t, 'finance');
    const context = {
      adminId: decider.id,
      role: 'finance',
      phone: null,
      ip: '127.0.0.1',
      userAgent: 'test',
    } as unknown as AdminContext;
    await t.db.transaction((tx) =>
      t.app
        .get(StaffOversightService)
        .recorded(tx, context, { action: 'money.payout_account_approve', countryCode: 'NG' }, async () => []),
    );
    expect(await about(decider, 'out_of_hours_money')).toHaveLength(1);
  });

  it("keeps an out-of-hours reveal on the day's alert when more reveals come after", async () => {
    const verification = await adminAs(t, 'verification');
    security({ ...outOfHoursNow(), idRevealAlertAt: 2, dailyIdReveals: 5 });
    await reveal(verification).then((r) => expect(r.status).toBe(200));
    vi.restoreAllMocks();
    security({ ...allDay, idRevealAlertAt: 2, dailyIdReveals: 5 });
    await reveal(verification).then((r) => expect(r.status).toBe(200));
    const [raised] = await about(verification, 'unusual_id_reveals');
    expect(raised!.message).toMatch(/revealed 2 people/);
    expect(raised!.message).toMatch(/out of hours/);
  });

  it("never stops a reveal over settings that can't be read", async () => {
    const verification = await adminAs(t, 'verification');
    const person = await signIn(t, 'agent');
    const countries = t.app.get(CountriesService);
    const broken = Object.assign(new Error('Unreadable settings'), { name: 'ZodError' });
    vi.spyOn(countries, 'currentSettingsIfAny').mockRejectedValue(broken);
    await request(t.http)
      .post(`/v1/admin/people/${person.userId}/reveal`)
      .set(verification.headers)
      .send({ note: 'Checking the ID against the selfie' })
      .expect(200);
  });

  it("needs no second database connection inside the action's transaction, so a busy server never stalls", async () => {
    const verification = await adminAs(t, 'verification');
    const person = await signIn(t, 'agent');
    security({ ...outOfHoursNow(), idRevealAlertAt: 1 });
    // Nine of the ten connections held, as by nine requests waiting on the same row: one left for this one.
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    const held = Array.from({ length: 9 }, () => t.db.transaction(() => gate));
    try {
      const res = await Promise.race([
        request(t.http)
          .post(`/v1/admin/people/${person.userId}/reveal`)
          .set(verification.headers)
          .send({ note: 'Checking the ID against the selfie' }),
        new Promise<'stalled'>((done) => setTimeout(() => done('stalled'), 5_000)),
      ]);
      expect(res === 'stalled' ? res : res.status).toBe(200);
    } finally {
      release();
      await Promise.all(held);
    }
  });
});
