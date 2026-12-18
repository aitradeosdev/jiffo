import { Inject, Injectable } from '@nestjs/common';
import { and, count, desc, eq, gt, ilike, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm';
import {
  AGENT_TIERS,
  agentTierLabel,
  commissionBpsFor,
  holdsEarnings,
  isWaiting,
  TERMINAL_STATES,
  type AgentTier,
} from '@jiffo/shared';
import { liveAccounts } from '../money/payout-accounts';
import { DB, type Db, type Tx } from '../db/database.module';
import {
  adminAudit,
  admins,
  agentPresence,
  agentProfiles,
  devices,
  errandRatings,
  errands,
  journalEntries,
  ledgerAccounts,
  paymentCards,
  payments,
  postings,
  sessions,
  users,
} from '../db/schema';
import { conflict, notFound, tooMany } from '../common/errors';
import { CountriesService } from '../countries/countries.service';
import { ErrandsService } from '../errands/errands.service';
import { PushService } from '../push/push.service';
import { AuditService } from './audit.service';
import { securityOf } from './approvals.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { flaggedErrand } from '../risk/flagged';
import { ApplicationsAdminService } from './applications-admin.service';
import { containing, cursorOf, exactTime, idPrefix, parseCursor, phoneDigits } from './list-helpers';
import { RankingService } from '../matching/ranking.service';
import { MatchingStatsService } from './matching-stats.service';
import type { AdminContext } from './admin.types';
import { StaffOversightService } from './staff-oversight.service';
import { refundedKobo } from './money-admin.service';

export const PEOPLE_ROLES = ['customer', 'agent'] as const;
export type PeopleRole = (typeof PEOPLE_ROLES)[number];

/** Agents seen within this long count as online, as on the matching screen. */
const ONLINE_MS = 10 * 60_000;

const usesApp = (app: PeopleRole) =>
  sql<boolean>`exists (select 1 from ${devices} where ${devices.userId} = ${users.id} and ${devices.app} = ${app})`;
const DONE_STATES = [...TERMINAL_STATES];

/** Customers and agents as support sees them: who they are, what they've done, and the levers on them. */
@Injectable()
export class PeopleAdminService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly errandsService: ErrandsService,
    private readonly push: PushService,
    private readonly audit: AuditService,
    private readonly countries: CountriesService,
    private readonly applications: ApplicationsAdminService,
    private readonly realtime: RealtimeGateway,
    private readonly oversight: StaffOversightService,
    private readonly ranking: RankingService,
    private readonly matchingStats: MatchingStatsService,
  ) {}

  /**
   * An agent's matching figures (M15): their acceptance rate over their last counted offers, completion rate,
   * errands left this week and any pause on their offers, with the offers they had in the last 30 days.
   */
  private async matchingOf(agentId: string, countryCode: string) {
    const [standing, offers30d] = await Promise.all([
      this.ranking.standing(agentId, countryCode),
      this.matchingStats.agentOffers(agentId),
    ]);
    return {
      acceptanceRate: standing.acceptanceRate,
      countedOffers: standing.countedOffers,
      completionRate: standing.completionRate,
      cancellations7d: standing.cancellations7d,
      offersPausedUntil: standing.offersPausedUntil,
      offers30d,
    };
  }

  /** What each tier means under the country's current settings: commission, and when earnings can be withdrawn. */
  private async tierTerms(countryCode: string) {
    const { settings } = await this.countries.currentSettings(countryCode);
    return AGENT_TIERS.map((tier) => ({
      tier,
      commissionBps: commissionBpsFor(settings.fees, tier),
      holdHours: holdsEarnings(tier) ? settings.timers.bronzePayoutHoldHours : 0,
    }));
  }

  /** Newest first. Searched by name, phone, email or part of the account id. */
  async list(query: { country: string; role: PeopleRole; q?: string; before?: string; limit: number }) {
    const cursor = parseCursor(query.before);
    const agent = query.role === 'agent';
    const rows = await this.db
      .select({
        id: users.id,
        firstName: users.firstName,
        lastName: users.lastName,
        phone: users.phone,
        status: users.status,
        createdAt: users.createdAt,
        cursorAt: exactTime(users.createdAt),
        tier: agentProfiles.tier,
        online: sql<boolean>`coalesce("agent_presence"."online"
          and "agent_presence"."located_at" > now() - make_interval(secs => ${ONLINE_MS / 1000}), false)`,
        // Written out with table names: inside a select list Drizzle leaves columns unqualified, and a bare
        // "id" inside these subqueries would mean the subquery's own table.
        // Errands flagged for fraud and not cleared are left out (F3).
        errands: agent
          ? sql<number>`(select count(*)::int from errands e where e.agent_id = "users"."id" and e.status = 'completed'
              and not ${flaggedErrand(sql`e.id`)})`
          : sql<number>`(select count(*)::int from errands e where e.customer_id = "users"."id"
              and not ${flaggedErrand(sql`e.id`)})`,
        rating: sql<number | null>`(select round(avg(r.stars)::numeric, 1)::float from errand_ratings r
          where r.ratee_id = "users"."id" and r.rater_role = ${agent ? 'customer' : 'agent'})`,
        // Only agents keep money with Jiffo: customers pay by card or from their bank as they go.
        balanceKobo: agent
          ? sql<number | null>`coalesce((select sum(a.balance)::bigint from ledger_accounts a
              where a.owner_id = "users"."id" and a.type in ('agent_available', 'agent_held')), 0)`
          : sql<number | null>`null`,
      })
      .from(users)
      .leftJoin(agentProfiles, eq(agentProfiles.userId, users.id))
      .leftJoin(agentPresence, eq(agentPresence.userId, users.id))
      .where(
        and(
          eq(users.countryCode, query.country),
          usesApp(query.role),
          query.q ? this.search(query.q) : undefined,
          cursor ? sql`(${users.createdAt}, ${users.id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : undefined,
        ),
      )
      .orderBy(desc(users.createdAt), desc(users.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      people: page.map(({ cursorAt: _, tier, ...r }) => ({
        ...r,
        balanceKobo: r.balanceKobo === null ? null : Number(r.balanceKobo),
        ...(agent ? { tier: tier ?? 'bronze' } : {}),
      })),
      next: rows.length > query.limit && last ? cursorOf(last) : null,
    };
  }

  private search(text: string): SQL | undefined {
    const like = containing(text);
    const phone = phoneDigits(text);
    const id = idPrefix(text);
    return or(
      ilike(sql`coalesce(${users.firstName}, '') || ' ' || coalesce(${users.lastName}, '')`, like),
      ilike(users.email, like),
      id ? ilike(sql`${users.id}::text`, id) : undefined,
      phone ? ilike(users.phone, `%${phone}%`) : undefined,
    );
  }

  /** One person in full: both sides of their activity, their money and payments, devices and payout account. */
  async detail(id: string) {
    const [user] = await this.db.select().from(users).where(eq(users.id, id));
    if (!user) throw notFound('person_not_found', 'Person not found');
    const [
      apps,
      profile,
      presence,
      asCustomer,
      asAgent,
      ratings,
      averages,
      balances,
      recent,
      money,
      paid,
      payout,
      live,
      tiers,
    ] = await Promise.all([
      this.db
        .select({
          app: devices.app,
          platform: devices.platform,
          name: devices.name,
          push: sql<boolean>`${devices.pushToken} is not null`,
          lastSeenAt: devices.lastSeenAt,
          riskSignals: devices.riskSignals,
          riskSignalsAt: devices.riskSignalsAt,
          signInRiskScore: devices.signInRiskScore,
          signInRiskReasons: devices.signInRiskReasons,
          activeSessions: sql<number>`(select count(*)::int from sessions s
              where s.device_id = "devices"."id" and s.revoked_at is null and s.expires_at > now())`,
        })
        .from(devices)
        .where(eq(devices.userId, id))
        .orderBy(desc(devices.lastSeenAt)),
      this.db
        .select({
          tier: agentProfiles.tier,
          tierSetAt: agentProfiles.tierSetAt,
          tierSetBy: admins.name,
          categoryKeys: agentProfiles.categoryKeys,
          takesPurchases: agentProfiles.takesPurchases,
          workRadiusKm: agentProfiles.workRadiusKm,
        })
        .from(agentProfiles)
        .leftJoin(admins, eq(admins.id, agentProfiles.tierSetBy))
        .where(eq(agentProfiles.userId, id)),
      this.db
        .select({ online: agentPresence.online, locatedAt: agentPresence.locatedAt })
        .from(agentPresence)
        .where(eq(agentPresence.userId, id)),
      this.counts(eq(errands.customerId, id)),
      this.counts(eq(errands.agentId, id)),
      this.db
        .select({
          raterRole: errandRatings.raterRole,
          stars: errandRatings.stars,
          comment: errandRatings.comment,
          errandId: errandRatings.errandId,
          createdAt: errandRatings.createdAt,
        })
        .from(errandRatings)
        .where(eq(errandRatings.rateeId, id))
        .orderBy(desc(errandRatings.createdAt))
        .limit(10),
      // Over every rating they've had, each side apart: not just the few shown.
      this.db
        .select({
          raterRole: errandRatings.raterRole,
          average: sql<number>`round(avg(${errandRatings.stars})::numeric, 1)::float`,
          count: sql<number>`count(*)::int`,
        })
        .from(errandRatings)
        .where(eq(errandRatings.rateeId, id))
        .groupBy(errandRatings.raterRole),
      this.db
        .select({ type: ledgerAccounts.type, balance: ledgerAccounts.balance })
        .from(ledgerAccounts)
        .where(eq(ledgerAccounts.ownerId, id)),
      this.db
        .select({
          id: errands.id,
          status: errands.status,
          description: errands.description,
          feeKobo: errands.feeKobo,
          createdAt: errands.createdAt,
          asAgent: sql<boolean>`${errands.agentId} = ${id}`,
        })
        .from(errands)
        .where(or(eq(errands.customerId, id), eq(errands.agentId, id)))
        .orderBy(desc(errands.createdAt))
        .limit(15),
      this.db
        .select({
          id: postings.id,
          account: ledgerAccounts.type,
          kind: journalEntries.kind,
          errandId: journalEntries.errandId,
          // Their accounts are owed by the platform: a credit (negative) is money in.
          amountKobo: sql<number>`(-${postings.amount})::bigint`,
          createdAt: postings.createdAt,
        })
        .from(postings)
        .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, postings.accountId))
        .innerJoin(journalEntries, eq(journalEntries.id, postings.journalId))
        .where(eq(ledgerAccounts.ownerId, id))
        .orderBy(desc(postings.id))
        .limit(20),
      // What they paid, newest first: for errands and tips, and the small checks on cards they saved.
      this.db
        .select({
          id: payments.id,
          createdAt: payments.createdAt,
          completedAt: payments.completedAt,
          status: payments.status,
          method: payments.method,
          purpose: payments.purpose,
          reference: payments.reference,
          errandId: payments.errandId,
          amountKobo: payments.amountKobo,
          paidKobo: payments.paidKobo,
          feesKobo: payments.feesKobo,
          refundedKobo: refundedKobo(),
          failureReason: payments.failureReason,
          senderName: payments.senderName,
          senderMismatch: payments.senderMismatch,
          cardId: paymentCards.id,
          cardBrand: paymentCards.brand,
          cardLast4: paymentCards.last4,
        })
        .from(payments)
        .leftJoin(paymentCards, eq(paymentCards.id, payments.cardId))
        .where(eq(payments.userId, id))
        .orderBy(desc(payments.createdAt), desc(payments.id))
        .limit(10),
      // The account withdrawals go to, or one waiting for support if there is no other.
      liveAccounts(this.db, id).then(({ approved, pending }) => {
        const account = approved ?? pending;
        return account ? [account] : [];
      }),
      this.liveErrands(id),
      this.tierTerms(user.countryCode),
    ]);
    const balance = (type: string) => Number(balances.find((b) => b.type === type)?.balance ?? 0);
    const isAgent = apps.some((a) => a.app === 'agent');
    const [application, matching] = isAgent
      ? await Promise.all([this.applications.detail(id), this.matchingOf(id, user.countryCode)])
      : [null, null];

    const avg = (role: 'customer' | 'agent') => averages.find((a) => a.raterRole === role)?.average ?? null;
    const p = payout[0];
    return {
      person: {
        id: user.id,
        firstName: user.firstName,
        lastName: user.lastName,
        phone: user.phone,
        email: user.email,
        status: user.status,
        countryCode: user.countryCode,
        createdAt: user.createdAt,
      },
      apps: [...new Set(apps.map((a) => a.app))],
      devices: apps,
      /** How they stand in matching, and the offers they had in the last 30 days (docs/matching.md, M15). */
      matching,
      agent: isAgent
        ? {
            tier: profile[0]?.tier ?? 'bronze',
            tiers,
            ratings: averages.find((a) => a.raterRole === 'customer')?.count ?? 0,
            tierSetAt: profile[0]?.tierSetAt ?? null,
            tierSetBy: profile[0]?.tierSetBy ?? null,
            categoryKeys: profile[0]?.categoryKeys ?? null,
            takesPurchases: profile[0]?.takesPurchases ?? true,
            // How far they will travel to a pickup; null for as far as matching allows. Hides errands past it.
            workRadiusKm: profile[0]?.workRadiusKm ?? null,
            online:
              !!presence[0]?.online &&
              !!presence[0].locatedAt &&
              Date.now() - presence[0].locatedAt.getTime() < ONLINE_MS,
            lastLocatedAt: presence[0]?.locatedAt ?? null,
            availableKobo: balance('agent_available'),
            heldKobo: balance('agent_held'),
            /** Withdrawals wait until then after an account change, and why (docs/security-plan.md, A6). */
            withdrawalsHeld:
              user.withdrawalsHeldUntil && user.withdrawalsHeldUntil > new Date()
                ? { until: user.withdrawalsHeldUntil, reason: user.withdrawalsHeldFor }
                : null,
            rating: avg('customer'),
            stats: asAgent,
            /** Their application: the provider's results and support's decision, never their documents. */
            application,
            payoutAccount: p
              ? {
                  bankName: p.bankName,
                  accountName: p.accountName,
                  last4: p.accountNumber.slice(-4),
                  since: p.createdAt,
                  /** Waiting for support: its name only nearly matched, and withdrawals can't go to it yet. */
                  inReview: p.reviewStatus === 'pending',
                }
              : null,
          }
        : null,
      customer: {
        rating: avg('agent'),
        stats: asCustomer,
        payments: paid.map(({ cardId, cardBrand, cardLast4, refundedKobo: back, ...r }) => ({
          ...r,
          refundedKobo: Number(back),
          card: cardId ? { id: cardId, brand: cardBrand, last4: cardLast4 } : null,
        })),
      },
      ratings,
      errands: recent,
      money: money.map((m) => ({ ...m, amountKobo: Number(m.amountKobo) })),
      liveErrands: live.map((e) => e.id),
    };
  }

  /**
   * A person's errands as admin sets tiers by them: errands flagged for fraud and not cleared are left out of
   * every count and counted on their own (docs/security-plan.md, F3).
   */
  private async counts(who: SQL) {
    const flagged = flaggedErrand(sql`"errands"."id"`);
    const [row] = await this.db
      .select({
        total: sql<number>`count(*) filter (where not ${flagged})::int`,
        completed: sql<number>`count(*) filter (where ${errands.status} = 'completed' and not ${flagged})::int`,
        cancelled: sql<number>`count(*) filter (where ${errands.status} in ('cancelled', 'expired')
          and not ${flagged})::int`,
        disputed: sql<number>`count(*) filter (where exists (select 1 from errand_events e
          where e.errand_id = "errands"."id" and e.to_status = 'disputed') and not ${flagged})::int`,
        flagged: sql<number>`count(*) filter (where ${flagged})::int`,
      })
      .from(errands)
      .where(who);
    return row ?? { total: 0, completed: 0, cancelled: 0, disputed: 0, flagged: 0 };
  }

  /** Errands the person is part of that haven't ended. */
  private liveErrands(id: string, db: Tx = this.db) {
    return db
      .select({ id: errands.id, status: errands.status, version: errands.version, customerId: errands.customerId })
      .from(errands)
      .where(and(or(eq(errands.customerId, id), eq(errands.agentId, id)), notInArray(errands.status, DONE_STATES)));
  }

  /**
   * Sets an agent's tier, which decides their commission and when earnings can be withdrawn, and tells the
   * agent. Choosing the tier they already have changes nothing.
   */
  async setTier(admin: AdminContext, id: string, tier: AgentTier, note: string) {
    const result = await this.db.transaction(async (tx) => {
      // Locks the person, so two changes at once are recorded one after the other.
      const [user] = await tx
        .select({ countryCode: users.countryCode })
        .from(users)
        .where(eq(users.id, id))
        .for('update');
      const [isAgent] = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.userId, id), eq(devices.app, 'agent')))
        .limit(1);
      if (!user || !isAgent) throw notFound('agent_not_found', 'This person is not an agent');
      const [before] = await tx
        .select({ tier: agentProfiles.tier })
        .from(agentProfiles)
        .where(eq(agentProfiles.userId, id));
      const previous = before?.tier ?? 'bronze';
      if (previous === tier) return { tier, changed: false, countryCode: user.countryCode };
      await tx
        .insert(agentProfiles)
        .values({ userId: id, tier, tierSetBy: admin.adminId, tierSetAt: new Date() })
        .onConflictDoUpdate({
          target: agentProfiles.userId,
          set: { tier, tierSetBy: admin.adminId, tierSetAt: new Date(), updatedAt: new Date() },
        });
      await this.audit.record(tx, admin, {
        action: 'agent.tier',
        targetType: 'person',
        targetId: id,
        countryCode: user.countryCode,
        data: { from: previous, to: tier, note },
      });
      return { tier, changed: true, countryCode: user.countryCode };
    });
    if (result.changed) {
      const terms = (await this.tierTerms(result.countryCode)).find((t) => t.tier === tier)!;
      await this.push.notifyUser(id, 'agent', {
        title: `You're now ${agentTierLabel(tier)}`,
        body: terms.holdHours
          ? `Your errand earnings become withdrawable ${terms.holdHours} hours after each hand-off.`
          : 'Your errand earnings are withdrawable as soon as each hand-off is done.',
        data: { type: 'agent.tier', tier },
      });
    }
    return { tier: result.tier, changed: result.changed };
  }

  /**
   * Stops someone using Jiffo: their sessions end, an agent goes offline, and errands still waiting for an
   * agent are cancelled by support, all in one transaction. Refused while they are part of an errand in
   * progress, which support settles first.
   */
  /**
   * A person's full legal name, date of birth, address and emergency contact, which are masked otherwise
   * (docs/security-plan.md, D5). Each reveal is in the audit log with its reason, and one staff member can
   * reveal only so many people a day (Settings, Security).
   */
  async reveal(admin: AdminContext, id: string) {
    const [person] = await this.db.select({ countryCode: users.countryCode }).from(users).where(eq(users.id, id));
    if (!person) throw notFound('person_not_found', 'Person not found');
    const application = await this.applications.detail(id, true);
    // Nothing masked to show: no reveal to count or log.
    if (!application) throw notFound('nothing_to_reveal', 'This person has no agent application');
    // The cap and the count are both the person's country's: each country sets its own (X10).
    const cap = (await securityOf(this.countries, person.countryCode)).dailyIdReveals;
    let refused = false;
    await this.db
      .transaction(async (tx) => {
        // One reveal at a time per admin, so a burst can't pass the cap before any is counted.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'reveal:' + admin.adminId}))`);
        const [today] = await tx
          .select({ n: count() })
          .from(adminAudit)
          .where(
            and(
              eq(adminAudit.adminId, admin.adminId),
              eq(adminAudit.action, 'person.reveal'),
              eq(adminAudit.countryCode, person.countryCode),
              gt(adminAudit.createdAt, new Date(Date.now() - 24 * 3_600_000)),
            ),
          );
        if ((today?.n ?? 0) >= cap) {
          refused = true;
          throw tooMany(
            'reveal_limit',
            `You've revealed ${cap} people's details in this country in the last day, the most allowed`,
          );
        }
        await this.audit.record(tx, admin, {
          action: 'person.reveal',
          targetType: 'person',
          targetId: id,
          countryCode: person.countryCode,
        });
      })
      .catch(async (error: unknown) => {
        // Owners hear of a staff member reaching the limit (D8), after the refused attempt is undone.
        if (refused) await this.oversight.revealLimit(admin, person.countryCode, cap).catch(() => undefined);
        throw error;
      });
    return {
      application: application
        ? {
            legalName: application.legalName,
            dateOfBirth: application.dateOfBirth,
            address: application.address,
            emergency: application.emergency,
          }
        : null,
    };
  }

  async suspend(admin: AdminContext, id: string, note: string) {
    const { closed } = await this.db.transaction(async (tx) => {
      // Accepting and creating errands share this lock, so neither can slip in while this runs.
      const [user] = await tx.select().from(users).where(eq(users.id, id)).for('update');
      if (!user) throw notFound('person_not_found', 'Person not found');
      if (user.status === 'suspended') throw conflict('already_suspended', 'This account is already suspended');
      const live = await tx
        .select()
        .from(errands)
        .where(and(or(eq(errands.customerId, id), eq(errands.agentId, id)), notInArray(errands.status, DONE_STATES)))
        .for('update');
      const inProgress = live.filter((e) => !isWaiting(e.status));
      if (inProgress.length) {
        throw conflict('has_live_errands', 'Settle their errands in progress first', {
          errandIds: inProgress.map((e) => e.id),
        });
      }
      // Only their own requests can be waiting: an errand that is waiting has no agent yet.
      const closedResults = [];
      for (const errand of live)
        closedResults.push(await this.errandsService.adminCancelWaiting(tx, errand, admin.adminId, note));

      await tx.update(users).set({ status: 'suspended', updatedAt: new Date() }).where(eq(users.id, id));
      await tx
        .update(sessions)
        .set({ revokedAt: new Date(), revokedReason: 'suspended' })
        .where(and(eq(sessions.userId, id), isNull(sessions.revokedAt)));
      await tx
        .update(agentPresence)
        .set({ online: false, lat: null, lng: null, location: null, locatedAt: null, updatedAt: new Date() })
        .where(eq(agentPresence.userId, id));
      await this.audit.record(tx, admin, {
        action: 'person.suspend',
        targetType: 'person',
        targetId: id,
        countryCode: user.countryCode,
        data: { note, from: user.status, to: 'suspended', closedErrands: live.map((e) => e.id) },
      });
      return { closed: closedResults };
    });
    // Their live connections end at once, on every server, before anything is announced to them.
    this.realtime.disconnectUser(id);
    // Boards drop the closed errands, and the customer hears they were cancelled.
    await this.errandsService.announce(closed);
    return { status: 'suspended' as const, closedErrands: closed.map((r) => r.after.id) };
  }

  async reactivate(admin: AdminContext, id: string, note: string) {
    return this.db.transaction(async (tx) => {
      const [user] = await tx.select().from(users).where(eq(users.id, id)).for('update');
      if (!user) throw notFound('person_not_found', 'Person not found');
      if (user.status === 'active') throw conflict('already_active', 'This account is already active');
      // Staff looked, so failed selfies (I8) count again from none.
      await tx
        .update(users)
        .set({ status: 'active', selfieFailures: 0, updatedAt: new Date() })
        .where(eq(users.id, id));
      await this.audit.record(tx, admin, {
        action: 'person.reactivate',
        targetType: 'person',
        targetId: id,
        countryCode: user.countryCode,
        data: { note, from: user.status, to: 'active' },
      });
      return { status: 'active' as const };
    });
  }
}
