import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import {
  byBestForYou,
  canRevealPin,
  perKmKobo,
  nextState,
  serviceFee,
  withPrices,
  countryPrices,
  type Prices,
  suggestedFee,
  TERMINAL_STATES,
  type AgentTier,
  type CountrySettings,
  type ErrandEvent,
  type ErrandState,
  DEFAULT_SECURITY_SETTINGS,
  DEFAULT_MATCHING_SETTINGS,
  agentReachKm,
  heldRefusal,
  matchRefusal,
  atTheEnd,
  backToBackFrom,
  AGENT_OUT_STATES,
  isWaiting,
  paidFromBank,
} from '@jiffo/shared';
import type { z } from 'zod';
import { APP_CONFIG, AppConfig } from '../config/app-config';
import { DB, type Db, type Tx } from '../db/database.module';
import {
  agentPresence,
  earningHolds,
  errandEvents,
  errandOffers,
  errandRatings,
  errandStops,
  errands,
  journalEntries,
  paymentCards,
  payments,
  users,
  PAID_CHANGES,
  type PaymentIntent,
} from '../db/schema';
import { CountriesService } from '../countries/countries.service';
import { ServiceAreasService } from '../countries/service-areas';
import { PricesService } from '../countries/prices.service';
import type { AuthContext } from '../auth/auth.types';
import { decrypt, encrypt, errandPinKey, numericCode, pinDigest, safeEqual } from '../common/crypto';
import { ApiError, badRequest, conflict, forbidden, locked, notFound, tooMany, unprocessable } from '../common/errors';
import { CardsService, cardView } from '../money/cards.service';
import { NeedsFunding } from '../money/errand-money';
import {
  bankPaymentView,
  chargeRefusal,
  ErrandPaymentsService,
  paymentNeeded,
  paymentPending,
  type BankPaymentView,
  type PayChoice,
} from '../money/errand-payments.service';
import { PaymentsService, type ErrandPaymentRecorded } from '../money/payments.service';
import { refuseUnknownFields } from '../common/zod-body';
import { ERRAND_TIMERS, type ErrandTimerJob, type ErrandTimers } from '../timers/errand-timers';
import { CustomerFundsLow, WalletService, type DisputeSplit } from '../money/wallet.service';
import { AgentsService } from '../agents/agents.service';
import { PresenceService, SHARE_STATES, TRAVEL_STATES } from '../agents/presence.service';
import { AgentApplicationService } from '../agents/application.service';
import { haversineMeters, MAPS, type MapsAdapter } from '../adapters/maps';
import { EligibilityService } from '../matching/eligibility.service';
import { MatchBlocksService } from '../matching/match-blocks.service';
import { OffersService } from '../matching/offers.service';
import { agentEarnsKobo } from './agent-earns';
import { ROAD_FACTOR, TravelTimesService } from '../matching/travel-times';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { UploadsService } from '../files/uploads.service';
import { RiskFlagsService } from '../risk/risk-flags.service';
import { EvidenceService } from './evidence.service';
import { participantRole } from './access';
import { ErrandNotifier, type TransitionResult } from './errand-notifier';
import { EVENT_DATA, type CreateErrandInput, type ErrandEventInput } from './errand-input';
import {
  errandView,
  transitionContext,
  type ErrandRow,
  type PersonSummary,
  type StopRow,
  type ViewerRole,
} from './errand-view';

type Patch = Partial<typeof errands.$inferInsert>;

/** What an errand forgets of its agent when they leave it, or it is taken back from them, before the start. */
const RELEASE_AGENT: Patch = {
  agentId: null,
  agentTier: null,
  pinCipher: null,
  pinHmac: null,
  pinAttempts: 0,
  pendingOfferKobo: null,
  acceptedAt: null,
  reachedPickupAt: null,
};

/** What an event changes beyond the status: `patch` is written with the transition, `record` goes in the event log. */
interface EventEffect {
  patch: Patch;
  record: Record<string, unknown>;
}

/** The last wrong hand-off PIN: the errand is frozen for support instead of the entry being refused. */
class PinLock {
  constructor(readonly attempts: number) {}
}

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** Whether a reported position is recent enough to count (Settings, Security: position counts for). */
const freshWithin = (at: Date | string | null | undefined, minutes: number) =>
  !!at && Date.now() - new Date(at).getTime() <= minutes * MINUTE_MS;

export interface Settlement {
  agentKobo: number;
  commissionKobo: number;
  itemsKobo: number;
  tipKobo: number;
  tier: string | null;
  /** Settled by support, which may have shared the fee differently from a hand-off. */
  bySupport: boolean;
  /** Bronze earnings wait before they can be withdrawn; null once available. */
  heldUntil: Date | null;
}

/** The events support sends from the admin panel. */
export const ADMIN_ERRAND_EVENTS = [
  'admin_cancel',
  'admin_intervene',
  'pause_release',
  'resume_release',
  'redeliver',
  'resolve_complete',
  'resolve_cancel',
] as const;
export type AdminErrandEvent = (typeof ADMIN_ERRAND_EVENTS)[number];

/**
 * Pausing a drop-off photo's automatic approval keeps when it was paused; resuming moves the time it is due
 * on by however long it was paused, so the customer and agent lose none of it (X2).
 */
function releasePatch(errand: ErrandRow, event: AdminErrandEvent, settings: CountrySettings): Patch {
  const now = new Date();
  if (event === 'pause_release') return { releasePausedAt: now };
  if (event !== 'resume_release') return {};
  const left =
    errand.releaseDueAt && errand.releasePausedAt
      ? Math.max(0, errand.releaseDueAt.getTime() - errand.releasePausedAt.getTime())
      : settings.timers.autoReleaseHours * HOUR_MS;
  return { releasePausedAt: null, releaseDueAt: new Date(now.getTime() + left) };
}

/** How far from the pickup the matching screen counts online agents. */
const NEARBY_RADIUS_KM = 3;

/** How an errand reached completed, for the customer's receipt. */
type CompletedBy = 'pin' | 'photo' | 'auto' | 'support';
const COMPLETED_BY: Partial<Record<string, CompletedBy>> = {
  confirm_pin: 'pin',
  approve_photo: 'photo',
  auto_release: 'auto',
  resolve_complete: 'support',
};

/** Events checked outside the errand's transaction first, and who may send them. */
const PRECHECKED: Partial<Record<string, 'customer' | 'agent'>> = {
  send_item_amount: 'agent',
  send_dropoff_photo: 'agent',
  raise_fee: 'customer',
};

/** Where an agent still carries an errand: one taken back to back (M10) waits until it is handed over. */
const STILL_CARRYING = ['started', 'item_pending', 'items_locked', 'delivered'] as const;

/** The agent is out on the errand: it can be carried with another (M13). */
const AGENT_OUT: ReadonlySet<string> = new Set(AGENT_OUT_STATES);
/** The changes after which an errand waits for an agent as it is, and its customer is asked to raise the fee (M8). */
const RAISE_PROMPTED: ReadonlySet<string> = new Set(['create', 'payment_received', 'take_back']);
/** Delivered, or a drop-off photo sent: its drop-off is behind the agent. Not unreachable: they go back. */
const DELIVERED: ReadonlySet<string> = new Set(['delivered', 'photo_pending']);
/** Items sent or bought, or delivered: its pickup is behind the agent. */
const PAST_PICKUP: ReadonlySet<string> = new Set([
  'item_pending',
  'items_locked',
  'delivered',
  'photo_pending',
  'unreachable',
]);

/** The errand this one is carried with (M13), and the way through both errands' stops. */
export interface Alongside {
  errandId: string;
  stops: Array<{
    errandId: string;
    kind: 'pickup' | 'dropoff';
    label: string | null;
    address: string;
    lat: number;
    lng: number;
    done: boolean;
  }>;
}

/**
 * Who answers for a payment a change needs: the customer, there in the app; nobody (an agent accepting); support;
 * or nobody because the change was paid for already, from the customer's bank.
 */
type Payer = 'customer' | 'absent' | 'support' | 'paid';

/** How the customer said to pay for a change, and the change, for a payment from their bank to make once it is in. */
interface FundingChoice {
  pay?: PayChoice;
  event?: string;
  data?: Record<string, unknown>;
  /** The agent accepting, when the customer isn't there: what is charged is for them. */
  agentId?: string;
}

@Injectable()
export class ErrandsService implements OnModuleInit {
  private readonly logger = new Logger('Errands');

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ERRAND_TIMERS) private readonly timers: ErrandTimers,
    private readonly countries: CountriesService,
    private readonly serviceAreas: ServiceAreasService,
    private readonly prices: PricesService,
    private readonly notifier: ErrandNotifier,
    private readonly wallet: WalletService,
    private readonly agents: AgentsService,
    @Inject(MAPS) private readonly maps: MapsAdapter,
    private readonly uploads: UploadsService,
    private readonly presence: PresenceService,
    private readonly applications: AgentApplicationService,
    private readonly risk: RiskFlagsService,
    private readonly evidence: EvidenceService,
    private readonly eligibility: EligibilityService,
    private readonly matchBlocks: MatchBlocksService,
    private readonly offers: OffersService,
    private readonly travelTimes: TravelTimesService,
    private readonly realtime: RealtimeGateway,
    private readonly cards: CardsService,
    private readonly errandPayments: ErrandPaymentsService,
    private readonly payments: PaymentsService,
  ) {}

  onModuleInit() {
    this.timers.setHandler((job) => this.applyTimer(job));
    // A payment toward an errand, recorded however its news came: out to agents if it was waiting for it, the
    // change it was paid for made, the agent told of a tip.
    this.payments.whenErrandPaid((recorded) => this.paymentRecorded(recorded));
  }

  /* ---------- Reading ---------- */

  private roleFor(errand: ErrandRow, auth: AuthContext): ViewerRole | null {
    const participant = participantRole(errand, auth);
    if (participant || auth.app === 'customer') return participant;
    const open = errand.status === 'requested' && errand.customerId !== auth.userId;
    if (open && errand.countryCode === auth.countryCode) return 'prospect';
    return null;
  }

  private async people(rows: ErrandRow[]) {
    const ids = [...new Set(rows.flatMap((r) => [r.customerId, r.agentId]).filter((id): id is string => !!id))];
    const found = ids.length
      ? await this.db.select({ id: users.id, firstName: users.firstName }).from(users).where(inArray(users.id, ids))
      : [];
    return new Map<string, PersonSummary>(found.map((u) => [u.id, u]));
  }

  private async views(rows: ErrandRow[], roleOf: (row: ErrandRow) => ViewerRole) {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const withItems = rows.filter((r) => r.itemAmountKobo !== null).map((r) => r.id);
    // The card an errand is paid with, for its customer only.
    const cardOf = (r: ErrandRow) => (roleOf(r) === 'customer' ? r.cardId : null);
    const cardIds = [...new Set(rows.map(cardOf).filter((id): id is string => !!id))];
    // A payment from the bank waiting for the customer's money, for them only, while it can still count.
    const bankIds = rows
      .filter((r) => roleOf(r) === 'customer' && r.status !== 'cancelled' && r.status !== 'expired')
      .map((r) => r.id);
    const [stops, people, locks, cards, waiting] = await Promise.all([
      this.db.select().from(errandStops).where(inArray(errandStops.errandId, ids)),
      this.people(rows),
      withItems.length
        ? this.db
            .select({ errandId: errandEvents.errandId })
            .from(errandEvents)
            .where(and(inArray(errandEvents.errandId, withItems), eq(errandEvents.event, 'lock_item_amount')))
        : Promise.resolve([]),
      cardIds.length
        ? this.db.select().from(paymentCards).where(inArray(paymentCards.id, cardIds))
        : Promise.resolve([]),
      bankIds.length
        ? this.db
            .select()
            .from(payments)
            .where(
              and(
                inArray(payments.errandId, bankIds),
                eq(payments.status, 'pending'),
                inArray(payments.method, ['transfer', 'ussd']),
                isNotNull(payments.instructions),
                or(isNull(payments.expiresAt), gt(payments.expiresAt, new Date())),
              ),
            )
            .orderBy(desc(payments.createdAt))
        : Promise.resolve([]),
    ]);
    const locked = new Set(locks.map((l) => l.errandId));
    const cardsBy = new Map(cards.map((c) => [c.id, cardView(c)]));
    // A tip asked of the bank is no longer wanted once the agent was tipped, however that was paid.
    const tipAsked = [...new Set(waiting.filter((p) => p.purpose === 'tip').map((p) => p.errandId!))];
    const tipped = new Set(
      tipAsked.length
        ? (
            await this.db
              .select({ key: journalEntries.key })
              .from(journalEntries)
              .where(
                inArray(
                  journalEntries.key,
                  tipAsked.map((id) => `errand:${id}:tip`),
                ),
              )
          ).map((j) => j.key.split(':')[1])
        : [],
    );
    const rowsBy = new Map(rows.map((r) => [r.id, r]));
    /**
     * Still what the errand waits for, so still shown: the errand's own payment while it waits for one, a change's
     * while the errand is as it was asked for, a tip's until the agent is tipped. Paid all the same, the money is kept
     * with the errand and goes back at the end.
     */
    const wanted = (p: (typeof waiting)[number]) => {
      const r = rowsBy.get(p.errandId!);
      if (!r) return false;
      if (p.intent) return p.intent.version === r.version;
      if (p.purpose === 'tip') return r.status === 'completed' && !tipped.has(r.id);
      return r.status === 'awaiting_payment';
    };
    // The newest still wanted, for each errand.
    const bankBy = new Map<string, BankPaymentView>();
    for (const p of waiting) {
      if (p.errandId && !bankBy.has(p.errandId) && wanted(p)) bankBy.set(p.errandId, bankPaymentView(p));
    }
    const stopsBy = new Map<string, StopRow[]>();
    for (const s of stops) stopsBy.set(s.errandId, [...(stopsBy.get(s.errandId) ?? []), s]);
    return rows.map((r) =>
      errandView(
        r,
        stopsBy.get(r.id) ?? [],
        { customer: people.get(r.customerId) ?? null, agent: r.agentId ? (people.get(r.agentId) ?? null) : null },
        roleOf(r),
        locked.has(r.id),
        cardsBy.get(cardOf(r) ?? '') ?? null,
        bankBy.get(r.id) ?? null,
      ),
    );
  }

  private async load(errandId: string, auth: AuthContext) {
    const [errand] = await this.db.select().from(errands).where(eq(errands.id, errandId));
    const role = errand ? this.roleFor(errand, auth) : null;
    if (!errand || !role) throw notFound('errand_not_found', 'Errand not found');
    // A waiting errand is shown only to agents who may take it: an account that signed in with a code alone isn't one.
    if (role === 'prospect' && !(await this.applications.approved(auth.userId))) {
      throw notFound('errand_not_found', 'Errand not found');
    }
    return { errand, role };
  }

  async get(errandId: string, auth: AuthContext) {
    const { errand, role } = await this.load(errandId, auth);
    return this.viewOne(errand, role, auth.userId);
  }

  /** The caller's own errands: as the customer in the customer app, as the agent in the agent app. */
  async listMine(auth: AuthContext, before: Date | undefined, limit: number) {
    const mine = auth.app === 'customer' ? eq(errands.customerId, auth.userId) : eq(errands.agentId, auth.userId);
    const rows = await this.db
      .select()
      .from(errands)
      .where(and(mine, before ? lt(errands.createdAt, before) : undefined))
      .orderBy(desc(errands.createdAt))
      .limit(limit);
    const views = await this.views(rows, () => (auth.app === 'customer' ? 'customer' : 'agent'));
    if (auth.app === 'customer') return views;
    // Agents see what each finished job earned them: their fee share plus any tip.
    const paid = await this.wallet.settlements(rows.filter((r) => r.status === 'completed').map((r) => r.id));
    return views.map((v) => {
      const p = paid.get(v.id);
      return { ...v, earnedKobo: p ? p.agentKobo + p.tipKobo : null };
    });
  }

  /**
   * The open errands near the agent that they may take (docs/matching.md, M1): nearest first, then newest. The
   * same check runs again when they accept.
   */
  async board(auth: AuthContext, q: { lat: number; lng: number; radiusKm: number; limit: number }) {
    const [, current] = await Promise.all([
      this.applications.assertApproved(auth.userId),
      this.countries.currentSettingsIfAny(auth.countryCode),
    ]);
    // A country with no settings saved yet keeps the starting rules (and has no errands to show).
    const security = current?.settings.security ?? DEFAULT_SECURITY_SETTINGS;
    const rules = current?.settings.matching ?? DEFAULT_MATCHING_SETTINGS;
    const me = await this.eligibility.agent(auth.userId, rules);
    // Only around where the agent's phone last said they are, so the board can't be asked about any place:
    // the search is centred there, and the place the app asks about must be close to it.
    if (haversineMeters(me, q) > security.boardNearKm * 1000) {
      throw unprocessable('not_here', 'The board shows errands near where you are');
    }
    // Urgent errands are offered to one agent at a time instead (docs/matching.md, M6) until their search reaches
    // its last step (M8): then they're on the board too, within that step's radius, for an agent with room for
    // one. With offers off for the country they always are. An agent with no room for an errand from the board is
    // told why, and still sees urgent ones if they have room for one of those.
    const boardFull = heldRefusal(me.held, false, rules);
    const urgentRoom = !heldRefusal(me.held, true, rules);
    if (boardFull && !urgentRoom) throw this.eligibility.refusal(boardFull);
    const tier = await this.agents.tier(auth.userId);
    const here = sql`ST_SetSRID(ST_MakePoint(${me.lng}, ${me.lat}), 4326)::geography`;
    const distance = sql<number>`ST_Distance(${errandStops.location}, ${here})`;
    // As far as the agent said they'd travel, within what admin allows.
    const reach = Math.min(q.radiusKm, agentReachKm(me, rules)) * 1000;
    const open = and(
      eq(errands.status, 'requested'),
      eq(errands.countryCode, auth.countryCode),
      // Never on the board while they're offered instead, so not counted as left out by preferences either.
      rules.offers
        ? or(
            eq(errands.urgent, false),
            and(
              sql`${errands.broadcastFeeKobo} = ${errands.feeKobo}`,
              // As far as its place's last step reached when it was opened (M14); the country's for older ones.
              sql`ST_DWithin(${errandStops.location}, ${here}, coalesce(${errands.broadcastReachMeters}, ${rules.searchStepsKm.at(-1)! * 1000}))`,
            ),
          )
        : undefined,
      ne(errands.customerId, auth.userId),
      sql`ST_DWithin(${errandStops.location}, ${here}, ${reach})`,
    );
    // Only errands in the agent's chosen categories, and purchase errands only if they take them.
    const filtered = !!me.categoryKeys || !me.takesPurchases;
    const wanted = and(
      open,
      me.categoryKeys ? inArray(errands.categoryKey, me.categoryKeys) : undefined,
      me.takesPurchases ? undefined : eq(errands.buy, false),
    );
    // Left out in the query, so the limit counts only errands the agent may take: scheduled errands too, for an
    // agent below the completion rate they need (M12).
    const scheduledOff =
      me.completionRate !== null && me.completionRate * 10_000 < rules.scheduledMinCompletionBps
        ? or(isNull(errands.scheduledFor), lte(errands.scheduledFor, new Date()))
        : undefined;
    // Heading somewhere (M13): only errands whose drop-off is far enough nearer their destination, also before the
    // limit.
    // Measured on a sphere, as the app's check is, with a metre to spare; an errand with no drop-off located is left
    // to that check too.
    const lastStop = sql`(select s.location from ${errandStops} s where s.errand_id = ${errands.id}
      order by s.seq desc limit 1)`;
    const towards = me.destination
      ? sql`(${lastStop} is null or ST_DWithin(${lastStop},
          ST_SetSRID(ST_MakePoint(${me.destination.lng}, ${me.destination.lat}), 4326)::geography,
          ${haversineMeters(me, me.destination) * (1 - rules.destinationCloserBps / 10_000) + 1}, false))`
      : undefined;
    const allowed = and(
      boardFull ? eq(errands.urgent, true) : urgentRoom ? undefined : eq(errands.urgent, false),
      this.eligibility.boardExclusions(auth.userId),
      scheduledOff,
      towards,
    );
    const pickupOf = and(eq(errandStops.errandId, errands.id), eq(errandStops.seq, 0));
    const [found, counts] = await Promise.all([
      this.db
        .select({ errand: errands, distanceMeters: distance })
        .from(errands)
        .innerJoin(errandStops, pickupOf)
        .where(and(wanted, allowed))
        .orderBy(distance, desc(errands.createdAt))
        .limit(q.limit),
      // How many nearby errands the agent's preferences leave out, so the board can say so.
      filtered
        ? this.db
            .select({
              all: sql<number>`count(*)::int`,
              wanted: sql<number>`count(*) filter (where ${wanted})::int`,
            })
            .from(errands)
            .innerJoin(errandStops, pickupOf)
            .where(open)
        : Promise.resolve([{ all: 0, wanted: 0 }]),
    ]);
    const facts = await this.eligibility.facts(
      auth.userId,
      found.map((r) => ({ id: r.errand.id, customerId: r.errand.customerId })),
    );
    const dropoffs = me.destination ? await this.eligibility.dropoffs(found.map((r) => r.errand.id)) : null;
    const allowedRows = found.filter(
      (r) =>
        !matchRefusal(
          me,
          this.eligibility.matchErrand(
            r.errand,
            Number(r.distanceMeters),
            auth.userId,
            facts,
            this.eligibility.offRoute(me, dropoffs?.get(r.errand.id), rules),
          ),
          rules,
        ),
    );
    // Holding a scheduled errand taken ahead (M12): no urgent errand that would make them late for it.
    const late = await Promise.all(
      allowedRows.map((r) => (r.errand.urgent ? this.eligibility.makesLate(me, r.errand.id, rules) : false)),
    );
    const rows = allowedRows.filter((_, i) => !late[i]);
    const views = await this.views(
      rows.map((r) => r.errand),
      () => 'prospect',
    );
    const earns = await Promise.all(rows.map((r) => this.agentEarns(r.errand, tier)));
    // "Best for you" (docs/matching.md, M11): quickest to reach, then most per km of the whole trip, then newest,
    // worked out from where the stops really are, not the rounded places agents are shown.
    const exact = rows.length
      ? await this.db
          .select({ errandId: errandStops.errandId, lat: errandStops.lat, lng: errandStops.lng })
          .from(errandStops)
          .where(
            inArray(
              errandStops.errandId,
              rows.map((r) => r.errand.id),
            ),
          )
          .orderBy(errandStops.errandId, errandStops.seq)
      : [];
    const stopsOf = new Map<string, Array<{ lat: number; lng: number }>>();
    for (const st of exact) stopsOf.set(st.errandId, [...(stopsOf.get(st.errandId) ?? []), st]);
    const pickups = views.map((v, i) => ({
      id: v.id,
      lat: stopsOf.get(v.id)![0]!.lat,
      lng: stopsOf.get(v.id)![0]!.lng,
      straightMeters: Math.round(Number(rows[i]!.distanceMeters)),
    }));
    const travel = rules.boardTravelTimes
      ? await this.travelTimes.boardTimes(me, pickups, rules)
      : new Map(pickups.map((p) => [p.id, TravelTimesService.estimate(p.straightMeters, rules)]));
    const listed = views.map((v, i) => {
      const toPickup = travel.get(v.id)!;
      const real = stopsOf.get(v.id)!;
      let along = 0;
      for (let s = 1; s < real.length; s++) along += haversineMeters(real[s - 1]!, real[s]!);
      return {
        ...v,
        distanceMeters: Math.round(Number(rows[i]!.distanceMeters)),
        agentEarnsKobo: earns[i]!,
        travelSeconds: toPickup.durationSeconds,
        travelEstimated: toPickup.estimated,
        perKmKobo: perKmKobo(earns[i]!, toPickup.distanceMeters, along * ROAD_FACTOR),
      };
    });
    return {
      errands: listed.sort(byBestForYou),
      hiddenByPreferences: Math.max(0, (counts[0]?.all ?? 0) - (counts[0]?.wanted ?? 0)),
      // How far the board reaches for this agent: their work radius, within what admin allows.
      reachKm: Math.min(q.radiusKm, agentReachKm(me, rules)),
      // Why errands from the board are left out, when the agent holds as many as they may: only urgent ones show.
      full: boardFull
        ? (this.eligibility.refusal(boardFull).getResponse() as { error: { code: string; message: string } }).error
        : null,
    };
  }

  async events(errandId: string, auth: AuthContext) {
    const { role } = await this.load(errandId, auth);
    if (role === 'prospect') throw notFound('errand_not_found', 'Errand not found');
    const rows = await this.db
      .select()
      .from(errandEvents)
      .where(eq(errandEvents.errandId, errandId))
      .orderBy(errandEvents.id);
    return rows.map((e) => {
      // Who took or left the errand is support's to know: a customer or a later agent never gets another
      // agent's ID from it (docs/security-plan.md, R4).
      const { agentId: _agent, ...data } = (e.data ?? {}) as Record<string, unknown>;
      return {
        id: e.id,
        event: e.event,
        fromStatus: e.fromStatus,
        toStatus: e.toStatus,
        actorRole: e.actorRole,
        // Support's notes and splits are internal; the apps only learn that support acted.
        data: e.actorRole === 'admin' ? { by: 'support' } : data,
        createdAt: e.createdAt,
      };
    });
  }

  /** The customer's hand-off PIN. Shown only once the agent has marked the errand delivered. */
  async pin(errandId: string, auth: AuthContext) {
    const { errand, role } = await this.load(errandId, auth);
    if (role !== 'customer') throw notFound('errand_not_found', 'Errand not found');
    if (!canRevealPin(errand.status) || !errand.pinCipher) {
      throw conflict('pin_not_available', 'Your PIN shows once the agent marks the errand delivered');
    }
    return { pin: this.openPin(errand.id, errand.pinCipher) };
  }

  /** The PIN from its cipher: under the errand's own key ("v2:"), or the master key for older errands. */
  private openPin(errandId: string, cipher: string) {
    return cipher.startsWith('v2:')
      ? decrypt(errandPinKey(this.config.PIN_KEY, errandId), cipher.slice(3))
      : decrypt(this.config.PIN_KEY, cipher);
  }

  /** The entered PIN against the errand's: by its keyed hash, or by decrypting it for older errands. */
  private pinMatches(errand: ErrandRow, pin: string) {
    if (errand.pinHmac) return safeEqual(pinDigest(errandPinKey(this.config.PIN_KEY, errand.id), pin), errand.pinHmac);
    return !!errand.pinCipher && safeEqual(this.openPin(errand.id, errand.pinCipher), pin);
  }

  /**
   * The most item money this errand may hold: a new (Bronze) agent's limit, and a new customer's (fewer
   * than the set number of finished errands), whichever is lower. Null when neither applies.
   */
  private async itemLimit(tx: Tx, errand: ErrandRow, settings: CountrySettings) {
    const limits: number[] = [];
    if ((errand.agentTier ?? 'bronze') === 'bronze') limits.push(settings.limits.newAgentItemLimitKobo);
    const [done] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(errands)
      .where(and(eq(errands.customerId, errand.customerId), eq(errands.status, 'completed')));
    if ((done?.n ?? 0) < settings.limits.newCustomerErrands) limits.push(settings.limits.newCustomerItemLimitKobo);
    return limits.length ? Math.min(...limits) : null;
  }

  /** Whether the agent's latest position is fresh and within the set distance of the drop-off. */
  private async assertAtDropoff(tx: Tx, errand: ErrandRow, settings: CountrySettings) {
    const meters = settings.security.handoffDistanceMeters;
    if (!meters) return;
    const { rows } = await tx.execute<{
      locatedAt: Date | string | null;
      distance: number | string | null;
      mocked: boolean;
    }>(sql`
      select p.located_at as "locatedAt", ST_Distance(p.location, s.location) as distance, p.mocked
      from agent_presence p, errand_stops s
      where p.user_id = ${errand.agentId} and s.errand_id = ${errand.id} and s.kind = 'dropoff'
        and p.location is not null
      order by s.seq desc limit 1`);
    const at = rows[0];
    if (!at || !freshWithin(at.locatedAt, settings.security.positionFreshMinutes)) {
      throw unprocessable('location_needed', 'Turn on location: Jiffo checks you are at the drop-off');
    }
    // A position the phone says is mocked (MB4) says nothing about where the agent is.
    if (at.mocked) {
      throw unprocessable('mock_location', 'Turn off mock location: Jiffo checks you are really at the drop-off');
    }
    const distance = Number(at.distance);
    if (distance > meters) {
      throw unprocessable('not_at_dropoff', 'Go to the drop-off first', { distanceMeters: Math.round(distance) });
    }
  }

  /* ---------- Creating ---------- */

  /**
   * Distance, time and the suggested fee for a route, under the prices where its pickup is now (its area, city
   * and state, then the country's). Only where Jiffo works: every stop inside a switched-on area.
   */
  async quote(auth: AuthContext, stops: Array<{ lat: number; lng: number }>) {
    const [{ settings }, served, route] = await Promise.all([
      this.countries.currentSettings(auth.countryCode),
      this.serviceAreas.servedAt(auth.countryCode, stops),
      this.maps.route(stops),
    ]);
    const outside = served.flatMap((at, i) => (at ? [] : [i]));
    if (outside.length) {
      throw unprocessable('outside_service_area', "Jiffo doesn't work there yet", { stops: outside });
    }
    const prices = await this.prices.pricesAt(settings, served[0]!);
    const here = withPrices(settings, prices);
    const suggestedFeeKobo = suggestedFee(here.pricing, route.distanceMeters);
    return {
      ...route,
      suggestedFeeKobo,
      minFeeKobo: here.pricing.minFeeKobo,
      serviceFeeKobo: serviceFee(suggestedFeeKobo, here.fees),
      // The prices there, so the app can work out the service fee for whatever fee the customer offers.
      prices,
    };
  }

  async create(auth: AuthContext, input: CreateErrandInput) {
    const [customer] = await this.db.select().from(users).where(eq(users.id, auth.userId));
    if (!customer?.firstName) throw conflict('profile_incomplete', 'Add your name before sending an errand');
    const country = customer.countryCode;
    const [{ version, settings: countrySettings }, served, category] = await Promise.all([
      this.countries.currentSettings(country),
      // Where Jiffo works: every stop inside a switched-on area. The pickup's area gives the errand its state,
      // whatever the app said.
      this.serviceAreas.servedAt(country, input.stops),
      this.countries.activeCategory(country, input.categoryKey),
    ]);
    const outside = served.flatMap((at, i) => (at ? [] : [i]));
    if (outside.length) {
      throw unprocessable('outside_service_area', "Jiffo doesn't work there yet", { stops: outside });
    }
    const pickupArea = served[0]!;
    // The prices where the pickup is (its area, city and state, then the country's): kept with the errand.
    const prices = await this.prices.pricesAt(countrySettings, pickupArea);
    const settings = withPrices(countrySettings, prices);
    if (!category) throw unprocessable('category_not_available', 'This category is not available');
    if (input.feeKobo < settings.pricing.minFeeKobo) {
      throw unprocessable('fee_too_low', 'The fee is below the minimum', { minFeeKobo: settings.pricing.minFeeKobo });
    }
    if (input.scheduledFor && input.scheduledFor.getTime() < Date.now() + 15 * MINUTE_MS) {
      throw unprocessable('schedule_too_soon', 'Schedule at least 15 minutes ahead, or send it now');
    }
    // Nothing is held until an agent accepts, when the card is charged. Paid from the bank, it waits for the
    // customer's money before it goes out at all.
    const serviceFeeKobo = serviceFee(input.feeKobo, settings.fees);
    const card = input.payWith === 'card' ? await this.cards.payable(auth, input.cardId) : null;
    const status: ErrandState = paidFromBank(input.payWith) ? 'awaiting_payment' : 'requested';

    const created = await this.db.transaction(async (tx) => {
      // Shares the lock a suspension takes, so an errand can't slip in while the account is being suspended.
      const [still] = await tx
        .select({ status: users.status })
        .from(users)
        .where(eq(users.id, auth.userId))
        .for('share');
      if (still?.status !== 'active')
        throw forbidden('account_suspended', 'This account is suspended. Contact support.');
      const [errand] = await tx
        .insert(errands)
        .values({
          countryCode: country,
          stateCode: pickupArea.stateCode,
          areaId: pickupArea.areaId,
          prices,
          customerId: customer.id,
          categoryKey: category.key,
          buy: input.buy ?? category.buyDefault,
          urgent: input.urgent,
          description: input.description,
          status,
          feeKobo: input.feeKobo,
          serviceFeeKobo,
          payWith: input.payWith,
          cardId: card?.id ?? null,
          scheduledFor: input.scheduledFor ?? null,
          settingsVersion: version,
        })
        .returning();
      await tx.insert(errandStops).values(
        input.stops.map((s, seq) => ({
          errandId: errand!.id,
          seq,
          kind: s.kind,
          label: s.label ?? null,
          address: s.address,
          lat: s.lat,
          lng: s.lng,
          location: sql`ST_SetSRID(ST_MakePoint(${s.lng}, ${s.lat}), 4326)::geography`,
        })),
      );
      await tx.insert(errandEvents).values({
        errandId: errand!.id,
        event: 'create',
        fromStatus: null,
        toStatus: status,
        actorRole: 'customer',
        actorId: customer.id,
      });
      await this.scheduleTimers(errand!, settings);
      // Waiting for its payment, it goes out once paid, and the wait for an agent starts then.
      if (status === 'requested') await this.scheduleRaisePrompt(errand!, settings);
      return errand!;
    });
    // Moderation flags it for the Risk queue if it asks for cash or money sent, or ends where it starts (E5).
    this.risk.errandCreated(created, input.stops);
    // An urgent errand is offered to one agent at a time (docs/matching.md, M6), the first offer with the other
    // errands sent in its state just now (M5).
    await this.offers.errandCreated(created);
    // On the board for agents around it at once (M11), unless offered one at a time instead, or not paid for yet.
    if (created.status === 'requested' && (!created.urgent || !settings.matching.offers)) {
      this.realtime.boardChanged(created.id, 'added');
    }

    return this.viewOne(created, 'customer', auth.userId);
  }

  /* ---------- Changing ---------- */

  /**
   * The settings an errand runs under. Its country and settings version never change, so this is read
   * before the transaction: a query on the pool while holding a locked connection could starve the pool.
   */
  /**
   * The errand's settings and currency, and the tier its money follows: the tier of the agent accepting
   * now, or the tier recorded when the current agent accepted.
   */
  private async settingsOf(errandId: string, acceptingAgentId?: string) {
    const [row] = await this.db
      .select({
        countryCode: errands.countryCode,
        settingsVersion: errands.settingsVersion,
        prices: errands.prices,
        agentTier: errands.agentTier,
      })
      .from(errands)
      .where(eq(errands.id, errandId));
    if (!row) return null;
    const [settings, { currency }, tier] = await Promise.all([
      this.countries.errandSettings(row),
      this.countries.basics(row.countryCode),
      acceptingAgentId ? this.agents.tier(acceptingAgentId) : Promise.resolve<AgentTier>(row.agentTier ?? 'bronze'),
    ]);
    return { settings, currency, tier };
  }

  /**
   * One errand in full: the list view, plus for its customer and agent the receipt, item and drop-off
   * photos (short-lived links) and whether they have rated it.
   */
  private async viewOne(errand: ErrandRow, role: ViewerRole, viewerId?: string) {
    const [view] = await this.views([errand], () => role);
    const empty = {
      photos: { items: [] as string[], dropoff: null as string | null },
      ratedByMe: false,
      tipped: false,
      held: { feeKobo: 0, itemsKobo: 0 },
      pendingOfferServiceFeeKobo: null as number | null,
      completedBy: null as CompletedBy | null,
      agentEarnsKobo: null as number | null,
      settlement: null as Settlement | null,
      agentLocation: null as { lat: number; lng: number; at: Date } | null,
      nearbyAgents: null as { count: number; radiusKm: number } | null,
      search: null as { radiusKm: number; everyone: boolean } | null,
      prices: null as Prices | null,
      noMatch: false,
      alongside: null as Alongside | null,
      sharedTrip: false,
      raisePromptAt: null as Date | null,
    };
    if (!viewerId) return { ...view!, ...empty };
    // An agent deciding whether to accept sees what they would earn at their tier.
    if (role === 'prospect') {
      return { ...view!, ...empty, agentEarnsKobo: await this.agentEarns(errand, await this.agents.tier(viewerId)) };
    }
    // Only look for what can exist: photos once the agent has started, ratings and tips once completed.
    const mayHavePhotos =
      !['requested', 'accepted', 'started'].includes(errand.status) || errand.itemAmountKobo !== null;
    const completed = errand.status === 'completed';
    // Money sits in escrow only between accept and the end of the errand.
    const mayHoldMoney = !isWaiting(errand.status) && !TERMINAL_STATES.has(errand.status);
    const offer = errand.pendingOfferKobo;
    const pickup = view!.stops[0]!;
    // The customer sees the agent's position while the agent is on the way for them (sharedWith).
    const travelling = SHARE_STATES.includes(errand.status);
    const [
      photoEvents,
      [rating],
      [tip],
      held,
      offerSettings,
      [ending],
      agentLocation,
      nearby,
      search,
      earns,
      settled,
      noMatch,
      pair,
      raisePromptAt,
    ] = await Promise.all([
      mayHavePhotos
        ? this.db
            .select({ event: errandEvents.event, data: errandEvents.data })
            .from(errandEvents)
            .where(
              and(
                eq(errandEvents.errandId, errand.id),
                inArray(errandEvents.event, ['send_item_amount', 'send_dropoff_photo']),
              ),
            )
            .orderBy(desc(errandEvents.id))
        : Promise.resolve([]),
      completed
        ? this.db
            .select({ id: errandRatings.id })
            .from(errandRatings)
            .where(and(eq(errandRatings.errandId, errand.id), eq(errandRatings.raterId, viewerId)))
        : Promise.resolve([]),
      completed && role === 'customer'
        ? this.db
            .select({ id: journalEntries.id })
            .from(journalEntries)
            .where(eq(journalEntries.key, `errand:${errand.id}:tip`))
        : Promise.resolve([]),
      mayHoldMoney ? this.wallet.heldFor(errand.id, errand.countryCode) : Promise.resolve(empty.held),
      // A new price's service fee follows the settings the errand was created under, as accepting it will.
      offer !== null ? this.countries.errandSettings(errand) : Promise.resolve(null),
      completed
        ? this.db
            .select({ event: errandEvents.event })
            .from(errandEvents)
            .where(and(eq(errandEvents.errandId, errand.id), eq(errandEvents.toStatus, 'completed')))
            .orderBy(desc(errandEvents.id))
            .limit(1)
        : Promise.resolve([]),
      // The customer follows their agent on the map while the errand runs.
      role === 'customer' && travelling && errand.agentId
        ? this.presence.locationFor(errand.id, errand.agentId)
        : Promise.resolve(null),
      // While matching, the customer sees how many agents are online near the pickup, never who or where.
      role === 'customer' && errand.status === 'requested'
        ? this.presence.onlineNear(
            errand.countryCode,
            pickup.lat,
            pickup.lng,
            NEARBY_RADIUS_KM * 1000,
            errand.customerId,
          )
        : Promise.resolve(null),
      // An urgent errand's customer sees how far its search reaches (M8), never who was asked.
      role === 'customer' && errand.status === 'requested' && errand.urgent
        ? this.offers.search(errand)
        : Promise.resolve(null),
      role === 'agent' ? this.agentEarns(errand, errand.agentTier ?? 'bronze') : Promise.resolve(null),
      // Support can pay the agent on an errand it settles as cancelled, too.
      (completed || errand.status === 'cancelled') && role === 'agent'
        ? this.settlementOf(errand)
        : Promise.resolve(null),
      // Whether this person chose "Don't match me again" with the other: never the other's choice.
      this.matchBlocks.chose(viewerId, role === 'customer' ? errand.agentId : errand.customerId),
      // Carried with another errand (M13): the agent sees both errands' stops in order; the customer only that
      // their agent carries another on the way.
      (role === 'agent' || role === 'customer') && AGENT_OUT.has(errand.status) ? this.pairOf(errand) : null,
      // While it waits for an agent, the customer's app asks about raising the fee when the server does (M8).
      role === 'customer' && errand.status === 'requested' ? this.raisePromptAt(errand) : null,
    ]);
    const items = (photoEvents.find((e) => e.event === 'send_item_amount')?.data.photos as string[] | undefined) ?? [];
    const dropoff = photoEvents.find((e) => e.event === 'send_dropoff_photo')?.data.photo as string | undefined;
    const link = items.length || dropoff ? await this.uploads.links(errand.countryCode) : null;
    return {
      ...view!,
      photos: {
        items: link ? await Promise.all(items.map(link)) : [],
        dropoff: link && dropoff ? await link(dropoff) : null,
      },
      ratedByMe: !!rating,
      noMatch,
      tipped: !!tip,
      held,
      pendingOfferServiceFeeKobo: offer !== null && offerSettings ? serviceFee(offer, offerSettings.fees) : null,
      completedBy: ending ? (COMPLETED_BY[ending.event] ?? null) : null,
      agentEarnsKobo: earns,
      settlement: settled,
      agentLocation,
      nearbyAgents: nearby === null ? null : { count: nearby, radiusKm: NEARBY_RADIUS_KM },
      search,
      // Its own prices (its area's, kept when it was sent; the country's for one from before), for the apps'
      // lowest fee and service fee when the fee is raised or a new price offered.
      prices: errand.prices ?? countryPrices(await this.countries.errandSettings(errand)),
      alongside: role === 'agent' ? pair : null,
      sharedTrip: !!pair,
      raisePromptAt,
    };
  }

  /**
   * When the customer of an errand waiting for an agent is asked whether to raise its fee (M8), as the raise_prompt
   * timer asks: a while after it went out to agents as it is now (sent, paid for, or taken back from its agent).
   * Null once it has changed since (a raise, say), or for one sent for later, which the timer never asks about.
   */
  private async raisePromptAt(errand: ErrandRow) {
    const [last] = await this.db
      .select({ event: errandEvents.event, at: errandEvents.createdAt })
      .from(errandEvents)
      .where(eq(errandEvents.errandId, errand.id))
      .orderBy(desc(errandEvents.id))
      .limit(1);
    if (!last || !RAISE_PROMPTED.has(last.event)) return null;
    if (errand.scheduledFor && errand.scheduledFor > last.at) return null;
    const { timers } = await this.countries.errandSettings(errand);
    const minutes = errand.urgent ? timers.raisePricePromptMinutes : timers.boardRaisePromptMinutes;
    return new Date(last.at.getTime() + minutes * MINUTE_MS);
  }

  /**
   * The errand carried with this one, if any (docs/matching.md, M13): whichever of the two was offered with the
   * other, by the agent holding this one.
   */
  private async partnerId(errand: Pick<ErrandRow, 'id' | 'agentId'>, agentId = errand.agentId) {
    if (!agentId) return null;
    const [offer] = await this.db
      .select({ errandId: errandOffers.errandId, pairedWith: errandOffers.pairedWith, order: errandOffers.pairOrder })
      .from(errandOffers)
      .where(
        and(
          eq(errandOffers.agentId, agentId),
          eq(errandOffers.status, 'accepted'),
          isNotNull(errandOffers.pairedWith),
          or(eq(errandOffers.errandId, errand.id), eq(errandOffers.pairedWith, errand.id)),
        ),
      )
      .orderBy(desc(errandOffers.answeredAt))
      .limit(1);
    if (!offer?.pairedWith) return null;
    return { otherId: offer.errandId === errand.id ? offer.pairedWith : offer.errandId, order: offer.order };
  }

  /** After a change to an urgent errand: the one carried with it, still under way, is told to look again. */
  private async partnerChanged(errand: ErrandRow) {
    if (!errand.urgent) return;
    try {
      const partner = await this.partnerId(errand, errand.agentId ?? undefined);
      if (!partner) return;
      const [other] = await this.db
        .select({ id: errands.id, customerId: errands.customerId, agentId: errands.agentId, status: errands.status })
        .from(errands)
        .where(eq(errands.id, partner.otherId));
      if (other && AGENT_OUT.has(other.status)) this.notifier.alongsideChanged(other);
    } catch (error) {
      // The change is saved; a missed nudge only leaves a screen to refresh on its own.
      this.logger.warn(`Telling the errand carried with ${errand.id} failed: ${(error as Error).message}`);
    }
  }

  /**
   * The errand this one is carried with (docs/matching.md, M13), while the same agent holds both, and the way
   * through both errands' stops kept when the second was accepted.
   */
  private async pairOf(errand: ErrandRow): Promise<Alongside | null> {
    const partner = await this.partnerId(errand);
    if (!partner?.order) return null;
    const { otherId, order } = partner;
    const [other] = await this.db
      .select({
        id: errands.id,
        agentId: errands.agentId,
        status: errands.status,
        reachedPickupAt: errands.reachedPickupAt,
      })
      .from(errands)
      .where(eq(errands.id, otherId));
    if (!other || other.agentId !== errand.agentId || !AGENT_OUT.has(other.status)) return null;
    const ids = [errand.id, otherId];
    const stops = await this.db
      .select({
        errandId: errandStops.errandId,
        seq: errandStops.seq,
        label: errandStops.label,
        address: errandStops.address,
        lat: errandStops.lat,
        lng: errandStops.lng,
      })
      .from(errandStops)
      .where(inArray(errandStops.errandId, ids))
      .orderBy(errandStops.errandId, errandStops.seq);
    const state = new Map([
      [errand.id, errand],
      [other.id, other],
    ]);
    // A pickup is behind the agent once they were seen there or have bought the items; a drop-off once delivered.
    const done = (id: string, kind: 'pickup' | 'dropoff') => {
      const e = state.get(id)!;
      return kind === 'pickup' ? e.reachedPickupAt !== null || PAST_PICKUP.has(e.status) : DELIVERED.has(e.status);
    };
    const at = (id: string, kind: 'pickup' | 'dropoff') => {
      const mine = stops.filter((s) => s.errandId === id);
      return kind === 'pickup' ? mine[0] : mine.at(-1);
    };
    return {
      errandId: otherId,
      stops: order.flatMap((s) => {
        const stop = at(s.errandId, s.kind);
        if (!stop) return [];
        return [
          {
            errandId: s.errandId,
            kind: s.kind,
            label: stop.label,
            address: stop.address,
            lat: stop.lat,
            lng: stop.lng,
            done: done(s.errandId, s.kind),
          },
        ];
      }),
    };
  }

  /**
   * Once an agent is off an errand, their location is kept only if they are still online or busy.
   * Best effort: the change is already saved, so a failure here is logged, not returned. The scheduled
   * sweep deletes any position left behind.
   */
  private async afterAgentLeft(before: ErrandRow, after: ErrandRow) {
    const travelling = (status: string) => (TRAVEL_STATES as readonly string[]).includes(status);
    if (!before.agentId || !travelling(before.status) || travelling(after.status)) return;
    try {
      await this.presence.forgetIfIdle(before.agentId);
    } catch (error) {
      this.logger.warn(`Could not clear agent ${before.agentId}'s position: ${String(error)}`);
    }
  }

  /** How a finished errand paid its agent, and when its held fee share becomes withdrawable. */
  private async settlementOf(errand: ErrandRow): Promise<Settlement | null> {
    const [paid, holds] = await Promise.all([
      this.wallet.settlements([errand.id]),
      this.db
        .select({ amountKobo: earningHolds.amountKobo, availableAt: earningHolds.availableAt })
        .from(earningHolds)
        .where(
          and(
            eq(earningHolds.errandId, errand.id),
            eq(earningHolds.userId, errand.agentId!),
            isNull(earningHolds.releasedAt),
            // A hold that is due already counts as available, as the wallet shows it.
            gt(earningHolds.availableAt, new Date()),
          ),
        ),
    ]);
    const p = paid.get(errand.id);
    if (!p) return null;
    // The fee share's own hold, not a later tip's.
    const feeHold = holds.find((h) => h.amountKobo === p.agentKobo);
    return { ...p, heldUntil: feeHold?.availableAt ?? null };
  }

  /** What the agent keeps from the fee after commission at their tier, under the errand's own settings. */
  private agentEarns(errand: ErrandRow, tier: AgentTier) {
    return agentEarnsKobo(this.countries, errand, tier);
  }

  /**
   * Runs one event from the customer or agent app through the state machine. `paid`: the change a payment from the
   * customer's bank was made for, now the money is in; short all the same, nothing more is asked for.
   */
  async transition(errandId: string, auth: AuthContext, input: ErrandEventInput, paid = false) {
    try {
      return await this.runTransition(errandId, auth, input, paid);
    } catch (error) {
      // An agent tried to accept but the customer's wallet no longer covers it: tell the customer.
      if (error instanceof CustomerFundsLow) await this.notifier.customerFundsLow(errandId);
      throw error;
    }
  }

  private async runTransition(errandId: string, auth: AuthContext, input: ErrandEventInput, paid: boolean) {
    // An event's data holds only the fields that event takes, and an event that takes none holds none.
    if (Object.prototype.hasOwnProperty.call(EVENT_DATA, input.event)) {
      refuseUnknownFields(EVENT_DATA[input.event as keyof typeof EVENT_DATA], input.data, ['data']);
    } else if (Object.keys(input.data).length) {
      throw badRequest('invalid_request', 'The request is not valid', {
        issues: Object.keys(input.data).map((k) => ({ path: `data.${k}`, message: 'Not a field this request takes' })),
      });
    }
    if (input.event === 'accept' && auth.app === 'agent') await this.applications.assertApproved(auth.userId);
    const money = await this.settingsOf(
      errandId,
      input.event === 'accept' && auth.app === 'agent' ? auth.userId : undefined,
    );
    if (!money) throw notFound('errand_not_found', 'Errand not found');
    const { settings } = money;
    // Some events need checks outside the errand's transaction: photos (the file store) and a raised fee
    // (the wallet). First make sure the caller may do this at all and is looking at the current errand,
    // so a stranger, a wrong state or a stale screen gets the right answer before any of that.
    const precheckActor = PRECHECKED[input.event];
    if (precheckActor) {
      const [current] = await this.db.select().from(errands).where(eq(errands.id, errandId));
      if (!current || this.roleFor(current, auth) !== precheckActor) {
        throw notFound('errand_not_found', 'Errand not found');
      }
      if (input.version !== undefined && input.version !== current.version) {
        throw conflict('errand_changed', 'This errand changed. Refresh and try again.', { version: current.version });
      }
      nextState(current.status, input.event, transitionContext(current, precheckActor));
      // Paid by card, the card is charged when an agent accepts at the new fee; from the bank, the difference is
      // paid before it goes up (WalletService). An errand paid from a wallet of before must be covered by it.
      if (input.event === 'raise_fee' && current.payWith === 'wallet') {
        const { amountKobo } = this.parse('raise_fee', input.data);
        await this.assertWalletCovers(current.customerId, current.countryCode, amountKobo, settings);
      }
    }
    if (input.event === 'send_item_amount') {
      const { photos } = this.parse('send_item_amount', input.data);
      await this.uploads.assertUploaded(photos, {
        ownerId: auth.userId,
        errandId,
        purposes: ['receipt', 'item_photo'],
      });
    }
    if (input.event === 'send_dropoff_photo') {
      const { photo } = this.parse('send_dropoff_photo', input.data);
      await this.uploads.assertUploaded([photo], { ownerId: auth.userId, errandId, purposes: ['dropoff_photo'] });
    }

    const { settings: live } = await this.countries.currentSettings(auth.countryCode);
    // An agent accepting is the one time the customer isn't there for their card.
    const payer = paid ? 'paid' : input.event === 'accept' && auth.app === 'agent' ? 'absent' : 'customer';
    const agentId = payer === 'absent' ? auth.userId : undefined;
    const how = { pay: input.pay, event: input.event, data: input.data, agentId };
    const outcome = await this.withFunding(errandId, payer, how, () =>
      this.db.transaction(async (tx) => {
        const [errand] = await tx.select().from(errands).where(eq(errands.id, errandId)).for('update');
        const role = errand ? this.roleFor(errand, auth) : null;
        // Too late: another agent has just accepted it (docs/matching.md, M7 and M8). Once under way, it's not found,
        // as for any errand that isn't theirs.
        if (errand && !role && input.event === 'accept' && auth.app === 'agent' && errand.status === 'accepted') {
          if (errand.countryCode === auth.countryCode) throw conflict('errand_taken', 'This errand was taken');
        }
        if (!errand || !role) throw notFound('errand_not_found', 'Errand not found');
        if (role === 'prospect' && input.event !== 'accept') throw notFound('errand_not_found', 'Errand not found');
        if (input.version !== undefined && input.version !== errand.version) {
          throw conflict('errand_changed', 'This errand changed. Refresh and try again.', { version: errand.version });
        }

        const actor = role === 'customer' ? 'customer' : 'agent';
        const to = nextState(errand.status, input.event, transitionContext(errand, actor));
        const event = input.event as ErrandEvent;
        const effect = await this.effectOf(tx, event, errand, auth, input.data, settings, money.tier, live);
        if (effect instanceof PinLock) {
          // Frozen for support: both escrows stay held until support decides.
          const record = { attempts: effect.attempts };
          const frozen = await this.write(
            tx,
            errand,
            'pin_locked',
            nextState(errand.status, 'pin_locked', transitionContext(errand, 'system')),
            { patch: { pinAttempts: effect.attempts }, record },
            'system',
            null,
          );
          await this.wallet.onErrandTransition(tx, { before: errand, after: frozen, event: 'pin_locked', ...money });
          await this.scheduleTimers(frozen, settings);
          return {
            error: locked('pin_locked', 'Too many wrong PINs. Jiffo support will look at this errand and sort it out.'),
            frozen: {
              before: errand,
              after: frozen,
              event: 'pin_locked',
              record,
              settings,
            } satisfies TransitionResult,
          };
        }
        if (effect instanceof ApiError) return { error: effect };

        const after = await this.write(tx, errand, event, to, effect, actor, auth.userId);
        await this.wallet.onErrandTransition(tx, { before: errand, after, event, ...money });
        await this.scheduleTimers(after, settings);
        // A scheduled errand taken ahead (M12): its agent is reminded to be online, and it is taken back from one who
        // isn't, by the Matching settings now.
        if (event === 'accept') await this.scheduleReadiness(after, live);
        return {
          role: role === 'prospect' ? ('agent' as const) : role,
          result: { before: errand, after, event, record: effect.record, settings } satisfies TransitionResult,
        };
      }),
    );

    if ('error' in outcome) {
      if ('frozen' in outcome && outcome.frozen) await this.notifier.transitioned(outcome.frozen);
      throw outcome.error;
    }
    await this.notifier.transitioned(outcome.result);
    await this.afterAgentLeft(outcome.result.before, outcome.result.after);
    await this.offers.errandChanged(outcome.result.after);
    await this.partnerChanged(outcome.result.after);
    return this.viewOne(outcome.result.after, outcome.role, auth.userId);
  }

  /**
   * Runs a change to an errand, first paying for what it is short of, then trying the change again: charged to its
   * card, or as `how.pay` says. `payer`: whether the customer is there to answer for a payment.
   */
  private async withFunding<T>(errandId: string, payer: Payer, how: FundingChoice, change: () => Promise<T>) {
    for (let charges = 0; ; charges += 1) {
      try {
        return await change();
      } catch (error) {
        if (!(error instanceof NeedsFunding)) throw error;
        // Still short after a charge: the errand changed meanwhile, so the caller looks again.
        if (charges >= 2) throw conflict('errand_changed', 'This errand changed. Refresh and try again.');
        await this.fund(errandId, error, payer, how);
      }
    }
  }

  /**
   * Pays for what a change needs: charged to the card the customer chose, or the errand's own; or asked of their
   * bank, the change then made once the money is in (paymentRecorded). Without a card, the customer is asked how
   * to pay; with nobody there, it can't be paid for.
   */
  private async fund(errandId: string, need: NeedsFunding, payer: Payer, how: FundingChoice) {
    const [errand] = await this.db.select({ payWith: errands.payWith }).from(errands).where(eq(errands.id, errandId));
    if (!errand) throw notFound('errand_not_found', 'Errand not found');
    // Nothing more is asked for a change already paid for, short all the same.
    if (payer === 'paid') throw paymentNeeded(need.shortKobo);
    const choice: PayChoice | null =
      (payer === 'customer' ? how.pay : undefined) ?? (errand.payWith === 'card' ? { method: 'card' } : null);
    if (!choice) {
      if (payer === 'support') {
        throw conflict('customer_funds_low', "The customer hasn't paid that much toward this errand. Charge less.");
      }
      if (payer === 'absent') {
        // An agent accepting an errand short of what it was paid: it waits for its customer to pay the rest.
        await this.paymentFailed(errandId, 'not_paid');
        throw conflict('customer_payment_failed', "The customer's payment didn't go through. Try another errand.");
      }
      throw paymentNeeded(need.shortKobo);
    }
    if (choice.method === 'card') {
      const outcome = await this.errandPayments.charge({
        errandId,
        purpose: 'errand',
        amountKobo: need.shortKobo,
        seen: need.seen,
        present: payer === 'customer',
        cardId: choice.cardId,
        acceptingAgentId: how.agentId,
      });
      if (outcome.status === 'paid' || outcome.status === 'changed') return;
      if (outcome.status === 'declined' && payer === 'absent') {
        // An agent accepting, with nobody to ask: the errand waits for its customer to pay, and the agent moves on.
        await this.paymentFailed(errandId, outcome.reason);
        throw conflict('customer_payment_failed', "The customer's payment didn't go through. Try another errand.");
      }
      // Another agent is accepting it, its card being charged for them: the first to be paid for wins
      // (docs/matching.md, M7). This agent's own accept asked again, or a charge whose answer was lost, is being
      // paid: the errand may yet be theirs, or free.
      if (
        outcome.status === 'busy' &&
        outcome.inFlight &&
        payer === 'absent' &&
        outcome.acceptingAgentId !== how.agentId
      ) {
        throw conflict('errand_taken', 'This errand was taken');
      }
      throw chargeRefusal(outcome);
    }
    const event = PAID_CHANGES.find((e) => e === how.event);
    const intent: PaymentIntent | null = event ? { event, version: need.seen.version, data: how.data ?? {} } : null;
    const outcome = await this.errandPayments.startFromBank({
      errandId,
      purpose: 'errand',
      method: choice.method,
      bank: choice.method === 'ussd' ? choice.bank : undefined,
      amountKobo: need.shortKobo,
      seen: need.seen,
      intent,
    });
    if (outcome.status === 'changed') return;
    if (outcome.status === 'busy') {
      throw conflict('errand_being_paid', 'A payment for this errand is going through. Try again in a minute.');
    }
    throw paymentPending(outcome.payment);
  }

  /** The card was turned down as an agent accepted: off the board until the customer pays, or the wait runs out. */
  private async paymentFailed(errandId: string, reason: string) {
    const money = await this.settingsOf(errandId);
    if (!money) return;
    const result = await this.db.transaction(async (tx) => {
      const [errand] = await tx.select().from(errands).where(eq(errands.id, errandId)).for('update');
      if (errand?.status !== 'requested') return null;
      return this.systemChange(tx, errand, 'payment_failed', { pendingOfferKobo: null }, { reason }, money);
    });
    if (result) await this.announce([result]);
  }

  /** Money reached an errand waiting for it: out to agents once it covers the fee. */
  async paymentArrived(errandId: string) {
    const money = await this.settingsOf(errandId);
    if (!money) return;
    const result = await this.db.transaction(async (tx) => {
      const [errand] = await tx.select().from(errands).where(eq(errands.id, errandId)).for('update');
      if (errand?.status !== 'awaiting_payment') return null;
      const paidKobo = await this.errandPayments.paidFor(errand.id, errand.countryCode, tx);
      if (paidKobo < errand.feeKobo + errand.serviceFeeKobo) return null;
      const out = await this.systemChange(tx, errand, 'payment_received', {}, {}, money);
      await this.scheduleRaisePrompt(out.after, money.settings);
      return out;
    });
    if (result) await this.announce([result]);
  }

  /**
   * A payment toward an errand, just recorded: the customer's screen looks again, an errand waiting for it goes out
   * to agents, the change the customer paid for is made if the errand is still as it was, and the agent hears of a tip.
   */
  private async paymentRecorded({ payment, errandStatus, tipped }: ErrandPaymentRecorded) {
    const errandId = payment.errandId;
    if (!errandId) return;
    this.notifier.paymentRecorded(errandId, payment.userId);
    if (tipped) await this.notifier.tipped(errandId, payment.paidKobo ?? payment.amountKobo);
    if (errandStatus === 'awaiting_payment') return this.paymentArrived(errandId);
    if (payment.intent) await this.makePaidChange(errandId, payment.intent);
  }

  /**
   * The change a payment from the customer's bank was made for, made now the money is in, as the customer: unless
   * the errand changed meanwhile, when the money stays with it for whatever comes next, and goes back at the end.
   */
  private async makePaidChange(errandId: string, intent: PaymentIntent) {
    const [errand] = await this.db.select().from(errands).where(eq(errands.id, errandId));
    if (!errand || errand.version !== intent.version) return;
    const customer: AuthContext = {
      userId: errand.customerId,
      sessionId: 'payment',
      deviceId: 'payment',
      app: 'customer',
      countryCode: errand.countryCode,
    };
    await this.transition(
      errandId,
      customer,
      { event: intent.event, version: intent.version, data: intent.data },
      true,
    ).catch((error: Error) =>
      this.logger.warn(`Errand ${errandId}: ${intent.event} was paid for but not made: ${error.message}`),
    );
  }

  /** A change the system makes, inside the caller's transaction with the errand locked. */
  private async systemChange(
    tx: Tx,
    errand: ErrandRow,
    event: ErrandEvent,
    patch: Patch,
    record: Record<string, unknown>,
    money: NonNullable<Awaited<ReturnType<ErrandsService['settingsOf']>>>,
  ): Promise<TransitionResult> {
    const to = nextState(errand.status, event, transitionContext(errand, 'system'));
    const after = await this.write(tx, errand, event, to, { patch, record }, 'system', null);
    await this.wallet.onErrandTransition(tx, { before: errand, after, event, ...money });
    await this.scheduleTimers(after, money.settings);
    return { before: errand, after, event, record, settings: money.settings };
  }

  /**
   * The customer pays for an errand waiting for its payment: sent to be paid from the bank, or its card turned down.
   * By card (the one named; an errand paid by card keeps it from then on), charged at once; or from the bank, by a
   * transfer or USSD, shown in the errand (`payment`) until the money is in. Once paid, it goes out to agents.
   */
  async pay(
    errandId: string,
    auth: AuthContext,
    choice: { method?: PayChoice['method']; cardId?: string; bank?: string },
  ) {
    const { errand, role } = await this.load(errandId, auth);
    if (role !== 'customer') throw notFound('errand_not_found', 'Errand not found');
    if (errand.status !== 'awaiting_payment') {
      throw conflict('not_awaiting_payment', "This errand isn't waiting for a payment");
    }
    // A card or a bank named says how; with neither, the way the errand was sent to be paid.
    const method =
      choice.method ??
      (choice.cardId
        ? 'card'
        : choice.bank
          ? 'ussd'
          : errand.payWith === 'ussd'
            ? 'ussd'
            : errand.payWith === 'card'
              ? 'card'
              : 'transfer');
    const card = method === 'card' ? await this.cards.payable(auth, choice.cardId ?? errand.cardId ?? undefined) : null;
    if (card && errand.payWith === 'card' && card.id !== errand.cardId) {
      await this.db.update(errands).set({ cardId: card.id, updatedAt: new Date() }).where(eq(errands.id, errand.id));
    }
    if (method === 'ussd' && !choice.bank) {
      throw unprocessable('ussd_bank_needed', 'Choose the bank you are paying from');
    }
    const needKobo = errand.feeKobo + errand.serviceFeeKobo;
    const paidKobo = await this.errandPayments.paidFor(errand.id, errand.countryCode);
    if (paidKobo < needKobo) {
      const seen = { version: errand.version, paidKobo };
      if (card) {
        const outcome = await this.errandPayments.charge({
          errandId,
          purpose: 'errand',
          amountKobo: needKobo - paidKobo,
          seen,
          present: true,
          cardId: card.id,
        });
        if (outcome.status !== 'paid' && outcome.status !== 'changed') throw chargeRefusal(outcome);
      } else {
        const outcome = await this.errandPayments.startFromBank({
          errandId,
          purpose: 'errand',
          method: method === 'ussd' ? 'ussd' : 'transfer',
          bank: choice.bank,
          amountKobo: needKobo - paidKobo,
          seen,
          intent: null,
        });
        if (outcome.status === 'changed')
          throw conflict('errand_changed', 'This errand changed. Refresh and try again.');
        if (outcome.status === 'busy') {
          throw conflict('errand_being_paid', 'A payment for this errand is going through. Try again in a minute.');
        }
      }
    }
    await this.paymentArrived(errand.id);
    return this.get(errandId, auth);
  }

  /**
   * Another of the customer's cards for an errand paid by card, from now on: after theirs was declined, say. A
   * completed errand still takes one, for a tip; a cancelled or expired one is never charged again.
   */
  async useCard(errandId: string, auth: AuthContext, cardId: string) {
    const { errand, role } = await this.load(errandId, auth);
    if (role !== 'customer') throw notFound('errand_not_found', 'Errand not found');
    if (errand.payWith !== 'card') throw conflict('not_paid_by_card', "This errand isn't paid by card");
    if (errand.status === 'cancelled' || errand.status === 'expired') {
      throw conflict('errand_ended', 'This errand has ended');
    }
    const card = await this.cards.payable(auth, cardId);
    await this.db.update(errands).set({ cardId: card.id, updatedAt: new Date() }).where(eq(errands.id, errand.id));
    return this.get(errandId, auth);
  }

  /**
   * The customer back from their bank's page, for a card payment it asked them to confirm: paid, still pending,
   * or failed. The app then tries what needed it again.
   */
  async confirmPayment(errandId: string, auth: AuthContext, reference: string) {
    const { errand, role } = await this.load(errandId, auth);
    if (role !== 'customer') throw notFound('errand_not_found', 'Errand not found');
    const [payment] = await this.db
      .select({ status: payments.status })
      .from(payments)
      .where(and(eq(payments.reference, reference), eq(payments.errandId, errand.id)));
    if (!payment) throw notFound('payment_not_found', 'Payment not found');
    let status = payment.status;
    let seen: string | null = null;
    if (status !== 'succeeded') {
      try {
        const synced = await this.payments.sync(reference);
        if (synced) {
          status = synced.payment.status;
          seen = synced.seen;
        }
      } catch (error) {
        // The provider can't be asked: shown as pending, and its news settles it.
        this.logger.warn(`Could not check payment ${reference}: ${(error as Error).message}`);
      }
    }
    if (status === 'succeeded') {
      await this.paymentArrived(errand.id);
      return { status: 'paid' as const };
    }
    return { status: status === 'failed' || seen === 'failed' ? ('failed' as const) : ('pending' as const) };
  }

  /** An errand paid from a wallet of before: the wallet must hold the new fee and its service fee. */
  private async assertWalletCovers(
    customerId: string,
    countryCode: string,
    feeKobo: number,
    settings: CountrySettings,
  ) {
    const neededKobo = feeKobo + serviceFee(feeKobo, settings.fees);
    const balanceKobo = await this.wallet.customerBalance(customerId, countryCode);
    if (balanceKobo < neededKobo) {
      throw conflict('insufficient_funds', "Your wallet doesn't cover that fee", { neededKobo, balanceKobo });
    }
  }

  /** A timer came due. It applies only if the errand has not moved since the timer was set. */
  async applyTimer(job: ErrandTimerJob) {
    if (job.event === 'release_reminder') return this.remindRelease(job);
    // Offers' timers act on the offer, whatever the errand's version now (docs/matching.md, M6).
    if (job.event === 'offer_expire') return job.offerId ? this.offers.expire(job.offerId) : undefined;
    if (job.event === 'offer_dispatch') return this.offers.retry(job.errandId);
    if (job.event === 'raise_prompt') return this.promptRaise(job);
    if (job.event === 'offer_batch') return this.offers.runBatch(job.errandId);
    if (job.event === 'scheduled_reminder') return this.remindToGoOnline(job);
    if (job.event === 'take_back') return this.takeBack(job);
    const money = await this.settingsOf(job.errandId);
    if (!money) return;
    const { settings } = money;
    const result = await this.db.transaction(async (tx) => {
      const [errand] = await tx.select().from(errands).where(eq(errands.id, job.errandId)).for('update');
      if (!errand || errand.version !== job.version || errand.status !== job.status) return null;
      const to = nextState(errand.status, job.event, transitionContext(errand, 'system'));
      const effect: EventEffect = { patch: {}, record: { timer: true } };
      const after = await this.write(tx, errand, job.event, to, effect, 'system', null);
      await this.wallet.onErrandTransition(tx, { before: errand, after, event: job.event as ErrandEvent, ...money });
      await this.scheduleTimers(after, settings);
      return {
        before: errand,
        after,
        event: job.event as ErrandEvent,
        record: effect.record,
        settings,
      } satisfies TransitionResult;
    });
    if (result) {
      await this.notifier.transitioned(result);
      await this.afterAgentLeft(result.before, result.after);
      await this.offers.errandChanged(result.after);
    }
  }

  /**
   * Support's own events: stepping into an errand, arranging a redelivery, and settling a dispute, either
   * the standard way (completed pays the agent as at a hand-off; cancelled returns everything) or with a
   * split. The caller's audit record is written in the same transaction as the change.
   */
  async adminTransition(
    errandId: string,
    adminId: string,
    input: { event: AdminErrandEvent; version: number; note: string; split?: DisputeSplit },
    audit: (tx: Tx, before: ErrandRow, after: ErrandRow) => Promise<unknown>,
  ) {
    const money = await this.settingsOf(errandId);
    if (!money) throw notFound('errand_not_found', 'Errand not found');
    const { settings } = money;
    if (input.split && input.event !== 'resolve_complete' && input.event !== 'resolve_cancel') {
      throw badRequest('split_not_allowed', 'Only settling a dispute shares out the money');
    }
    // Settling may charge the customer's card for items they never locked, with them not there to confirm it.
    const result = await this.withFunding(errandId, 'support', {}, () =>
      this.db.transaction(async (tx) => {
        const [errand] = await tx.select().from(errands).where(eq(errands.id, errandId)).for('update');
        if (!errand) throw notFound('errand_not_found', 'Errand not found');
        if (input.version !== errand.version) {
          throw conflict('errand_changed', 'This errand changed. Refresh and try again.', { version: errand.version });
        }
        const to = nextState(errand.status, input.event, transitionContext(errand, 'admin'));
        const effect: EventEffect = {
          patch: { pendingOfferKobo: null, ...releasePatch(errand, input.event, settings) },
          record: { note: input.note, by: 'support', ...(input.split ? { split: input.split } : {}) },
        };
        const after = await this.write(tx, errand, input.event, to, effect, 'admin', adminId);
        if (input.split) {
          await this.wallet.resolveDispute(tx, after, input.split, { ...money, beforeVersion: errand.version });
        } else {
          await this.wallet.onErrandTransition(tx, { before: errand, after, event: input.event, ...money });
        }
        await this.scheduleTimers(after, settings);
        await audit(tx, errand, after);
        return { before: errand, after, event: input.event as ErrandEvent, record: effect.record, settings };
      }),
    );
    await this.notifier.transitioned(result);
    await this.afterAgentLeft(result.before, result.after);
    await this.offers.errandChanged(result.after);
    return { id: result.after.id, status: result.after.status, version: result.after.version };
  }

  /**
   * Inside the caller's transaction, with the errand row already locked: support closes an errand still
   * waiting for an agent, or the system does (no admin id) when it suspends the account itself. Nothing is
   * held yet, so no money moves. Call announce() after the commit.
   */
  async adminCancelWaiting(tx: Tx, errand: ErrandRow, adminId: string | null, note: string): Promise<TransitionResult> {
    const actor = adminId ? 'admin' : 'system';
    const money = await this.settingsOf(errand.id);
    if (!money) throw notFound('errand_not_found', 'Errand not found');
    const to = nextState(errand.status, 'admin_cancel', transitionContext(errand, actor));
    const effect: EventEffect = {
      patch: { pendingOfferKobo: null },
      record: { note, by: adminId ? 'support' : 'system' },
    };
    const after = await this.write(tx, errand, 'admin_cancel', to, effect, actor, adminId);
    await this.wallet.onErrandTransition(tx, { before: errand, after, event: 'admin_cancel', ...money });
    return { before: errand, after, event: 'admin_cancel', record: effect.record, settings: money.settings };
  }

  /** After a caller's transaction commits: updates open screens and tells people about changes made in it. */
  async announce(results: TransitionResult[]) {
    for (const r of results) {
      await this.notifier.transitioned(r);
      await this.afterAgentLeft(r.before, r.after);
      await this.offers.errandChanged(r.after);
    }
  }

  /** One line on an errand's record. Only write() changes the errand itself. */
  private async logEvent(
    tx: Tx,
    errand: ErrandRow,
    event: string,
    to: ErrandState,
    actorRole: 'customer' | 'agent' | 'system' | 'admin',
    actorId: string | null,
    data: Record<string, unknown>,
  ) {
    await tx.insert(errandEvents).values({
      errandId: errand.id,
      event,
      fromStatus: errand.status,
      toStatus: to,
      actorRole,
      actorId,
      data,
    });
  }

  private async write(
    tx: Tx,
    errand: ErrandRow,
    event: string,
    to: ErrandState,
    effect: EventEffect,
    actorRole: 'customer' | 'agent' | 'system' | 'admin',
    actorId: string | null,
  ) {
    const now = new Date();
    const [after] = await tx
      .update(errands)
      .set({
        ...effect.patch,
        status: to,
        version: errand.version + 1,
        updatedAt: now,
        ...(to === 'completed' ? { completedAt: now } : {}),
        ...(to === 'cancelled' ? { cancelledAt: now } : {}),
        // Once the errand is over, nobody needs its PIN again.
        ...(TERMINAL_STATES.has(to) ? { pinCipher: null, pinHmac: null } : {}),
        // The drop-off photo's timer is over once the errand moves on, however it does.
        ...(errand.status === 'photo_pending' && to !== 'photo_pending'
          ? { releaseDueAt: null, releasePausedAt: null }
          : {}),
      })
      .where(and(eq(errands.id, errand.id), eq(errands.version, errand.version)))
      .returning();
    if (!after) throw conflict('errand_changed', 'This errand changed. Refresh and try again.');
    await this.logEvent(tx, errand, event, to, actorRole, actorId, effect.record);
    // Going into dispute, however it happens, makes its evidence pack in this same transaction: the errand
    // exactly as it was at that moment (E8).
    if (to === 'disputed' && errand.status !== 'disputed') await this.evidence.onDispute(tx, after, event);
    return after;
  }

  private parse<E extends keyof typeof EVENT_DATA>(event: E, data: Record<string, unknown>) {
    const parsed = EVENT_DATA[event].safeParse(data);
    if (!parsed.success) {
      throw badRequest('invalid_request', 'The request is not valid', {
        issues: parsed.error.issues.map((i) => ({
          path: ['data', ...i.path.map(String)].join('.'),
          message: i.message,
        })),
      });
    }
    return parsed.data as z.infer<(typeof EVENT_DATA)[E]>;
  }

  /**
   * The checks and field changes for one event. Returns an ApiError (instead of throwing) when the
   * refusal must still be saved, such as a wrong PIN counting towards the limit.
   */
  private async effectOf(
    tx: Tx,
    event: ErrandEvent,
    errand: ErrandRow,
    auth: AuthContext,
    data: Record<string, unknown>,
    settings: CountrySettings,
    tier: AgentTier,
    /** The country's settings now: the security limits apply as admin sets them, also to errands already made. */
    live: CountrySettings,
  ): Promise<EventEffect | ApiError | PinLock> {
    const now = new Date();
    const releaseAgent = RELEASE_AGENT;

    switch (event) {
      case 'accept': {
        // Shares the lock a suspension takes: an agent being suspended can't accept at the same moment.
        const [agent] = await tx
          .select({ firstName: users.firstName, status: users.status })
          .from(users)
          .where(eq(users.id, auth.userId))
          .for('share');
        if (agent?.status !== 'active')
          throw forbidden('account_suspended', 'This account is suspended. Contact support.');
        if (!agent.firstName) throw conflict('profile_incomplete', 'Add your name before accepting errands');
        // One accept at a time per agent, so the errands they hold can't be raced past the rules.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'agent-accept:' + auth.userId}))`);
        // The same check as the board's, as matching rules stand now (docs/matching.md, M1).
        const me = await this.eligibility.agent(auth.userId, live.matching, tx);
        const pickupMeters = await this.eligibility.pickupMeters(errand.id, me, tx);
        const facts = await this.eligibility.facts(auth.userId, [errand], tx);
        // Offered back to back (M10): taken while holding the errand it follows, with nothing more behind it, while
        // back-to-back offers are on and the agent still may get one.
        const [following] =
          errand.urgent && live.matching.offers && live.matching.backToBack
            ? await tx
                .select({ id: errandOffers.id })
                .from(errandOffers)
                .where(
                  and(
                    eq(errandOffers.errandId, errand.id),
                    eq(errandOffers.agentId, auth.userId),
                    eq(errandOffers.status, 'open'),
                    eq(errandOffers.backToBack, true),
                    gt(errandOffers.expiresAt, now),
                  ),
                )
            : [];
        const [pickup] = following
          ? await tx
              .select({ lat: errandStops.lat, lng: errandStops.lng })
              .from(errandStops)
              .where(and(eq(errandStops.errandId, errand.id), eq(errandStops.seq, 0)))
          : [];
        const current = pickup ? backToBackFrom(me, pickup, live.matching) : null;
        // Offered with another (M13): taken beside the errand it was offered with, while two at once is on and the
        // way through both still keeps each customer's errand within the minutes Settings, Matching give.
        // Not once it is open to everyone (M8): then it goes to the first who may take it, as any other would.
        const [pairedOffer] =
          errand.urgent && live.matching.offers && live.matching.twoAtOnce && errand.broadcastFeeKobo !== errand.feeKobo
            ? await tx
                .select({ pairedWith: errandOffers.pairedWith })
                .from(errandOffers)
                .where(
                  and(
                    eq(errandOffers.errandId, errand.id),
                    eq(errandOffers.agentId, auth.userId),
                    eq(errandOffers.status, 'open'),
                    isNotNull(errandOffers.pairedWith),
                    gt(errandOffers.expiresAt, now),
                  ),
                )
            : [];
        const [pairPickup] = pairedOffer
          ? await tx
              .select({ lat: errandStops.lat, lng: errandStops.lng })
              .from(errandStops)
              .where(and(eq(errandStops.errandId, errand.id), eq(errandStops.seq, 0)))
          : [];
        const pair = pairPickup ? await this.eligibility.pairing(me, errand.id, pairPickup, live.matching, tx) : null;
        const paired = pair && pair.held.id === pairedOffer!.pairedWith ? pair : null;
        // Heading somewhere (M13): only an errand whose drop-off brings them closer, from where they start it.
        const dropoff = me.destination ? (await this.eligibility.dropoffs([errand.id], tx)).get(errand.id) : null;
        const origin = current?.dropoff && !atTheEnd(current) ? current.dropoff : me;
        const refused = matchRefusal(
          me,
          this.eligibility.matchErrand(
            errand,
            pickupMeters,
            auth.userId,
            facts,
            this.eligibility.offRoute({ ...origin, destination: me.destination }, dropoff, live.matching),
          ),
          live.matching,
          { backToBack: !!current, paired: !!paired },
        );
        if (refused) throw this.eligibility.refusal(refused);
        // Holding a scheduled errand taken ahead (M12): never an urgent errand that would make them late for it,
        // however it is taken. Carried with another, the pairing made sure of that through both errands' stops.
        if (errand.urgent && !paired && (await this.eligibility.makesLate(me, errand.id, live.matching, tx))) {
          throw this.eligibility.refusal('late_for_scheduled');
        }
        // Open to everyone once its search reached its last step (M8), but only within that step's radius.
        const toEveryone = errand.urgent && live.matching.offers && errand.broadcastFeeKobo === errand.feeKobo;
        const reach = errand.broadcastReachMeters ?? live.matching.searchStepsKm.at(-1)! * 1000;
        if (toEveryone && pickupMeters > reach) {
          throw this.eligibility.refusal('too_far');
        }
        // An urgent errand goes to the agent it is offered to, while the offer stands (docs/matching.md, M7):
        // one conditional change, in this transaction, with the errand locked. Open to everyone, and with offers
        // off: to the first who may take it.
        if (errand.urgent && live.matching.offers && !toEveryone) {
          const [taken] = await tx
            .update(errandOffers)
            // Carried with another: the way through both, from where the agent is as they take it.
            .set({ status: 'accepted', answeredAt: now, ...(paired ? { pairOrder: paired.stops } : {}) })
            .where(
              and(
                eq(errandOffers.errandId, errand.id),
                eq(errandOffers.agentId, auth.userId),
                eq(errandOffers.status, 'open'),
                gt(errandOffers.expiresAt, now),
              ),
            )
            .returning({ id: errandOffers.id });
          if (!taken) throw conflict('not_offered', 'This errand is offered to another agent');
        }
        const pin = numericCode(4);
        const key = errandPinKey(this.config.PIN_KEY, errand.id);
        return {
          patch: {
            agentId: auth.userId,
            agentTier: tier,
            acceptedAt: now,
            pinCipher: `v2:${encrypt(key, pin)}`,
            pinHmac: pinDigest(key, pin),
            pinAttempts: 0,
          },
          record: { agentId: auth.userId },
        };
      }
      case 'withdraw':
      case 'release_agent':
        return { patch: releaseAgent, record: { agentId: errand.agentId } };
      case 'cancel':
        return { patch: { pendingOfferKobo: null }, record: this.parse('cancel', data) };
      case 'send_offer': {
        const { amountKobo } = this.parse('send_offer', data);
        const [recent] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(errandEvents)
          .where(
            and(
              eq(errandEvents.errandId, errand.id),
              eq(errandEvents.event, 'send_offer'),
              gt(errandEvents.createdAt, new Date(now.getTime() - MINUTE_MS)),
            ),
          );
        if ((recent?.n ?? 0) >= live.security.offersPerMinute) {
          throw tooMany('too_many_offers', 'Wait a minute before sending another price');
        }
        if (amountKobo === errand.feeKobo)
          throw unprocessable('offer_unchanged', 'The new price is the same as the current fee');
        if (amountKobo < settings.pricing.minFeeKobo) {
          throw unprocessable('fee_too_low', 'The fee is below the minimum', {
            minFeeKobo: settings.pricing.minFeeKobo,
          });
        }
        return { patch: { pendingOfferKobo: amountKobo }, record: { amountKobo, previousFeeKobo: errand.feeKobo } };
      }
      case 'raise_fee': {
        const { amountKobo } = this.parse('raise_fee', data);
        if (amountKobo <= errand.feeKobo) {
          throw unprocessable('fee_not_raised', 'The new fee must be higher than the current one', {
            feeKobo: errand.feeKobo,
          });
        }
        return {
          patch: { feeKobo: amountKobo, serviceFeeKobo: serviceFee(amountKobo, settings.fees) },
          record: { amountKobo, previousFeeKobo: errand.feeKobo },
        };
      }
      case 'accept_offer':
        return {
          patch: {
            feeKobo: errand.pendingOfferKobo!,
            serviceFeeKobo: serviceFee(errand.pendingOfferKobo!, settings.fees),
            pendingOfferKobo: null,
          },
          record: { amountKobo: errand.pendingOfferKobo, previousFeeKobo: errand.feeKobo },
        };
      case 'decline_offer':
        return { patch: { pendingOfferKobo: null }, record: { amountKobo: errand.pendingOfferKobo } };
      case 'start': {
        // An errand taken back to back (M10) starts once the one it waited behind is handed over: delivered and
        // its PIN entered, or its photo sent, whatever the customer then does with it.
        const [taken] = errand.urgent
          ? await tx
              .select({ id: errandOffers.id })
              .from(errandOffers)
              .where(
                and(
                  eq(errandOffers.errandId, errand.id),
                  eq(errandOffers.agentId, auth.userId),
                  eq(errandOffers.status, 'accepted'),
                  eq(errandOffers.backToBack, true),
                ),
              )
              .limit(1)
          : [];
        if (taken) {
          const [onAnother] = await tx
            .select({ id: errands.id })
            .from(errands)
            .where(
              and(
                eq(errands.agentId, auth.userId),
                ne(errands.id, errand.id),
                inArray(errands.status, [...STILL_CARRYING]),
              ),
            )
            .limit(1);
          if (onAnother) {
            throw conflict('finish_current', 'Finish the errand you are on first: this one starts after it');
          }
        }
        return { patch: { startedAt: now }, record: {} };
      }
      case 'send_item_amount': {
        const { amountKobo, photos } = this.parse('send_item_amount', data);
        const limit = await this.itemLimit(tx, errand, live);
        if (limit !== null && amountKobo > limit) {
          throw unprocessable(
            'item_limit',
            'This is more item money than this errand can hold. Contact support for big purchases.',
            {
              limitKobo: limit,
            },
          );
        }
        return { patch: { itemAmountKobo: amountKobo }, record: { amountKobo, photos } };
      }
      case 'mark_delivered':
        await this.assertAtDropoff(tx, errand, live);
        return { patch: { deliveredAt: now }, record: {} };
      case 'confirm_pin': {
        const { pin } = this.parse('confirm_pin', data);
        const limit = settings.limits.pinAttempts;
        // Locked before this check existed: frozen now rather than opened again.
        if (errand.pinAttempts >= limit) return new PinLock(errand.pinAttempts);
        await this.assertAtDropoff(tx, errand, live);
        if (!this.pinMatches(errand, pin)) {
          const attempts = errand.pinAttempts + 1;
          if (attempts >= limit) return new PinLock(attempts);
          await tx.update(errands).set({ pinAttempts: attempts }).where(eq(errands.id, errand.id));
          // On the errand's record, for support and the customer: never the digits tried.
          await this.logEvent(tx, errand, 'pin_wrong', errand.status, 'agent', auth.userId, {
            attemptsLeft: limit - attempts,
          });
          return unprocessable('wrong_pin', 'That PIN is not right', { attemptsLeft: limit - attempts });
        }
        return { patch: {}, record: { method: 'pin' } };
      }
      case 'send_dropoff_photo': {
        // The photo is for a customer who isn't there: the agent waits at the drop-off first, and is still there.
        await this.assertAtDropoff(tx, errand, live);
        const waitMs = settings.timers.dropoffWaitMinutes * MINUTE_MS;
        const waited = errand.deliveredAt ? now.getTime() - errand.deliveredAt.getTime() : 0;
        if (waited < waitMs) {
          const minutes = Math.ceil((waitMs - waited) / MINUTE_MS);
          throw conflict(
            'dropoff_wait',
            `Wait ${minutes} more minute${minutes === 1 ? '' : 's'} at the drop-off before sending a photo`,
            { secondsLeft: Math.ceil((waitMs - waited) / 1000) },
          );
        }
        return {
          // Approved by itself after the errand's set hours unless the customer acts first (X1).
          patch: {
            releaseDueAt: new Date(now.getTime() + settings.timers.autoReleaseHours * HOUR_MS),
            releasePausedAt: null,
          },
          record: this.parse('send_dropoff_photo', data),
        };
      }
      case 'report_unreachable':
        return { patch: {}, record: this.parse('report_unreachable', data) };
      case 'open_dispute':
        return { patch: { pendingOfferKobo: null }, record: { ...this.parse('open_dispute', data), by: auth.app } };
      default:
        return { patch: {}, record: {} };
    }
  }

  /**
   * A reminder to the customer that a drop-off photo waits for them (X3), if it still does: the errand is as
   * it was when the reminder was set, so not approved, disputed or paused since.
   */
  private async remindRelease(job: ErrandTimerJob) {
    // Waits for a change in progress (a resume setting this very reminder) to commit, as applyTimer does.
    const errand = await this.db.transaction(async (tx) => {
      const [row] = await tx.select().from(errands).where(eq(errands.id, job.errandId)).for('share');
      return row;
    });
    if (!errand || errand.version !== job.version || errand.status !== 'photo_pending') return;
    if (errand.releasePausedAt || !errand.releaseDueAt) return;
    await this.notifier.remindRelease(errand, errand.releaseDueAt);
  }

  /**
   * The errand still waits as it was sent, its fee never raised: the customer is asked to raise it, or keep waiting.
   * Nothing is asked once anything changed (a raise, a new price, an agent), as the version then differs.
   */
  /**
   * Still waiting after a while, the customer is asked whether to raise the fee (docs/matching.md, M8). Not for one
   * scheduled for later, which waits on the board by design.
   */
  private async scheduleRaisePrompt(errand: ErrandRow, settings: CountrySettings) {
    if (errand.scheduledFor && errand.scheduledFor.getTime() > Date.now()) return;
    const minutes = errand.urgent ? settings.timers.raisePricePromptMinutes : settings.timers.boardRaisePromptMinutes;
    await this.timers.schedule(
      { errandId: errand.id, event: 'raise_prompt', status: 'requested', version: errand.version },
      minutes * MINUTE_MS,
    );
  }

  private async promptRaise(job: ErrandTimerJob) {
    const [errand] = await this.db.select().from(errands).where(eq(errands.id, job.errandId));
    if (!errand || errand.status !== 'requested' || errand.version !== job.version) return;
    await this.notifier.raisePrompt(errand);
  }

  /**
   * A scheduled errand just taken ahead (docs/matching.md, M12): its agent is reminded to be online some minutes
   * before the start, and a few minutes later it is taken back if they still aren't. Both for this agent alone,
   * whatever else changes on the errand meanwhile.
   */
  private async scheduleReadiness(errand: ErrandRow, live: CountrySettings) {
    if (!errand.scheduledFor || !errand.agentId) return;
    const { scheduledOnlineMinutes, scheduledTakeBackMinutes } = live.matching;
    const job = { errandId: errand.id, status: errand.status, version: errand.version, agentId: errand.agentId };
    const untilStart = errand.scheduledFor.getTime() - Date.now();
    const remindIn = untilStart - scheduledOnlineMinutes * MINUTE_MS;
    const takeBackIn = untilStart - scheduledTakeBackMinutes * MINUTE_MS;
    if (remindIn > 0) {
      await this.timers.schedule(
        { ...job, event: 'scheduled_reminder', takeBackMinutes: scheduledTakeBackMinutes },
        remindIn,
      );
    }
    if (takeBackIn > 0) await this.timers.schedule({ ...job, event: 'take_back' }, takeBackIn);
  }

  /** Whether the agent is online now, as they last said. */
  private async isOnline(agentId: string, db: Db | Tx = this.db) {
    const [presence] = await db
      .select({ online: agentPresence.online })
      .from(agentPresence)
      .where(eq(agentPresence.userId, agentId));
    return !!presence?.online;
  }

  /** Still theirs and still to start: the scheduled errand a reminder or take-back is for (M12). */
  private stillTheirs(errand: ErrandRow | undefined, job: ErrandTimerJob): errand is ErrandRow {
    return !!errand && errand.status === 'accepted' && !!job.agentId && errand.agentId === job.agentId;
  }

  /** The scheduled errand's agent should be online by now: one who isn't is told, and when it goes elsewhere. */
  private async remindToGoOnline(job: ErrandTimerJob) {
    const [errand] = await this.db.select().from(errands).where(eq(errands.id, job.errandId));
    if (!this.stillTheirs(errand, job) || !errand.scheduledFor || (await this.isOnline(job.agentId!))) return;
    const { timezone } = await this.countries.basics(errand.countryCode);
    // In the country's own time; the take-back as it was set when they accepted.
    const startsAt = new Intl.DateTimeFormat('en', { timeZone: timezone, hour: 'numeric', minute: '2-digit' }).format(
      errand.scheduledFor,
    );
    const takeBackMinutes =
      job.takeBackMinutes ??
      (await this.countries.currentSettings(errand.countryCode)).settings.matching.scheduledTakeBackMinutes;
    await this.notifier.goOnlineReminder(errand, job.agentId!, startsAt, takeBackMinutes);
  }

  /**
   * The scheduled errand's agent still isn't online (M12): it is taken back and sent as urgent, offered one agent at
   * a time as any urgent errand, and it counts against them as leaving it. The customer and the agent are told.
   */
  private async takeBack(job: ErrandTimerJob) {
    const money = await this.settingsOf(job.errandId);
    if (!money) return;
    const { settings } = money;
    const result = await this.db.transaction(async (tx) => {
      const [errand] = await tx.select().from(errands).where(eq(errands.id, job.errandId)).for('update');
      if (!this.stillTheirs(errand, job) || (await this.isOnline(job.agentId!, tx))) return null;
      const to = nextState(errand.status, 'take_back', transitionContext(errand, 'system'));
      const effect: EventEffect = {
        // Urgent now, and no longer for later: due within minutes.
        patch: { ...RELEASE_AGENT, urgent: true, scheduledFor: null },
        record: { agentId: errand.agentId, scheduledFor: errand.scheduledFor, timer: true },
      };
      // Under the agent's name, so it counts against them as leaving an errand does.
      const after = await this.write(tx, errand, 'take_back', to, effect, 'system', errand.agentId);
      await this.wallet.onErrandTransition(tx, { before: errand, after, event: 'take_back', ...money });
      await this.scheduleTimers(after, settings);
      // Urgent now: if no one takes it a while, the customer is asked whether to raise the fee, as for any (M8).
      await this.timers.schedule(
        { errandId: after.id, event: 'raise_prompt', status: 'requested', version: after.version },
        settings.timers.raisePricePromptMinutes * MINUTE_MS,
      );
      return {
        before: errand,
        after,
        event: 'take_back' as const,
        record: effect.record,
        settings,
      } satisfies TransitionResult;
    });
    if (!result) return;
    await this.notifier.transitioned(result);
    await this.notifier.takenBack(result.after, job.agentId!);
    await this.afterAgentLeft(result.before, result.after);
    await this.offers.errandChanged(result.after);
  }

  /**
   * Sets the system timer for the state the errand just entered, if that state has one. Called inside
   * the transaction: if the timer cannot be stored the change is rolled back, so an errand is never left
   * in a state whose timer is missing. A timer whose transaction later fails finds a different version
   * when it fires and does nothing.
   */
  private async scheduleTimers(errand: ErrandRow, settings: CountrySettings) {
    const t = settings.timers;
    const plan: Partial<Record<ErrandState, [ErrandTimerJob['event'], number]>> = {
      item_pending: ['item_lock_timeout', t.itemLockMinutes * MINUTE_MS],
      awaiting_payment: ['payment_timeout', t.paymentWaitMinutes * MINUTE_MS],
      photo_pending: ['auto_release', t.autoReleaseHours * HOUR_MS],
      unreachable: ['unreachable_timeout', t.unreachableHours * HOUR_MS],
      ...(errand.urgent
        ? { requested: ['expire', t.urgentExpiryMinutes * MINUTE_MS] as [ErrandTimerJob['event'], number] }
        : {}),
    };
    if (errand.status === 'photo_pending') return this.scheduleRelease(errand, settings);
    const due = plan[errand.status];
    if (!due) return;
    await this.timers.schedule(
      { errandId: errand.id, event: due[0], status: errand.status, version: errand.version },
      due[1],
    );
  }

  /**
   * A drop-off photo's timers (X1, X3): the automatic approval when it is due, and each reminder still to come,
   * at the hours Settings, Security give now, counted from the photo (moved on by any pause). None while
   * support has it paused.
   */
  private async scheduleRelease(errand: ErrandRow, settings: CountrySettings) {
    if (errand.releasePausedAt) return;
    const now = Date.now();
    const hours = settings.timers.autoReleaseHours;
    const due = errand.releaseDueAt?.getTime() ?? now + hours * HOUR_MS;
    const job = { errandId: errand.id, status: errand.status, version: errand.version };
    await this.timers.schedule({ ...job, event: 'auto_release' }, due - now);
    const live = await this.countries.currentSettingsIfAny(errand.countryCode);
    const reminders = live?.settings.security.releaseReminderHours ?? DEFAULT_SECURITY_SETTINGS.releaseReminderHours;
    const sent = due - hours * HOUR_MS;
    for (const h of reminders) {
      const at = sent + h * HOUR_MS;
      if (h >= hours || at <= now) continue;
      await this.timers.schedule({ ...job, event: 'release_reminder', remindAt: h }, at - now);
    }
  }
}
