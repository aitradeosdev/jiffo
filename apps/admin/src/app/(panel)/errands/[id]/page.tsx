import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { adminErrandPermission, type ErrandState, type PayWith } from '@jiffo/shared';
import { ChatList, WHO, type ChatMessage } from '@/components/chat-list';
import { Badge, Card, Notice } from '@/components/ui';
import { api, ApiError, getCountry, getMe } from '@/lib/api';
import { ACCOUNT, EVENT, getCategories, JOURNAL, nameOf, PAID_WITH, STATUS, type PersonRef } from '@/lib/errands';
import { cardName, dateTime, money } from '@/lib/format';
import { answerText, duration, OFFER_STATUS, partsText, type OfferStatus } from '@/lib/matching';
import { ActionsForm } from './actions-form';
import { EvidenceForm } from './evidence-form';
import { TrailMap } from './trail-map';

export const metadata: Metadata = { title: 'Errand' };

interface Detail {
  /** Fraud flags on the errand (E5, E6). */
  flags: Array<{ id: string; queue: string; kind: string; label: string; status: string }>;
  /** Who called whom through Jiffo (E8). */
  calls: Array<{ id: string; callerRole: 'customer' | 'agent'; provider: string; createdAt: string }>;
  /** The GPS trail as kept now (G1, G4). */
  trail: {
    points: Array<{ agentId: string; lat: number; lng: number; mocked: boolean; accuracy: number | null; at: string }>;
    more: boolean;
  };
  /** Dispute evidence packs, newest first (E8). */
  evidence: Array<{ id: string; reason: string; sha256: string; createdAt: string; takenBy: string | null }>;
  errand: {
    id: string;
    countryCode: string;
    status: ErrandState;
    version: number;
    description: string;
    categoryKey: string;
    buy: boolean;
    urgent: boolean;
    feeKobo: number;
    serviceFeeKobo: number;
    itemAmountKobo: number | null;
    payWith: PayWith;
    scheduledFor: string | null;
    agentTier: string | null;
    pinAttempts: number;
    /** While a drop-off photo waits: when it is approved by itself, and since when that is paused (X1, X2). */
    releaseDueAt: string | null;
    releasePausedAt: string | null;
    createdAt: string;
  };
  customer: (PersonRef & { status: string }) | null;
  agent: (PersonRef & { status: string; tier: string }) | null;
  stops: Array<{ seq: number; kind: string; label: string | null; address: string; lat: number; lng: number }>;
  events: Array<{
    id: number;
    event: string;
    toStatus: ErrandState;
    actorRole: string;
    actorName: string | null;
    data: Record<string, unknown>;
    createdAt: string;
  }>;
  chat: ChatMessage[];
  photos: Array<{ purpose: string; from: string | null; url: string; createdAt: string }>;
  money: {
    heldFeeKobo: number;
    heldItemsKobo: number;
    paidKobo: number;
    card: { brand: string; last4: string } | null;
    customerBalanceKobo: number;
    standard: { agentKobo: number; jiffoKobo: number };
    chargeableKobo: number;
    journal: Array<{
      id: string;
      kind: string;
      data: Record<string, unknown>;
      createdAt: string;
      postings: Array<{ account: string; owner: string | null; amountKobo: number }>;
    }>;
  };
  ratings: Array<{ raterRole: string; stars: number; comment: string | null }>;
  actions: string[];
  /** Every offer of it, in order, ranked how and with what answer (docs/matching.md, M15). */
  offers: Array<{
    id: string;
    agent: { id: string; firstName: string | null; lastName: string | null };
    rank: number;
    status: OfferStatus;
    feeKobo: number;
    score: number;
    parts: Record<string, number>;
    travelSeconds: number;
    travelEstimated: boolean;
    straightMeters: number;
    counts: boolean;
    /** Offered back to back, to wait behind the errand the agent was on (M10). */
    backToBack: boolean;
    /** Offered to carry with another errand the agent held (M13). */
    paired: boolean;
    offeredAt: string;
    answeredAt: string | null;
  }>;
  /** Who was told once it was open to everyone (M8): each agent once, as last told, up to 500. */
  toldAgents: number;
  broadcasts: Array<{
    agent: { id: string; firstName: string | null; lastName: string | null };
    feeKobo: number;
    straightMeters: number;
    toldAt: string;
  }>;
}

const PHOTO: Record<string, string> = {
  receipt: 'Receipt',
  item_photo: 'Items',
  dropoff_photo: 'Drop-off',
  chat_photo: 'In chat',
};
const DONE: Record<string, string> = {
  admin_cancel: 'Errand cancelled. The customer has been told.',
  admin_intervene: 'You stepped in. The errand is in dispute and its money stays held.',
  pause_release: 'Automatic approval paused. Both sides have been told.',
  resume_release: 'Automatic approval running again. Both sides have been told.',
  redeliver: 'Redelivery arranged. Both sides have been told.',
  resolve_complete: 'Settled as complete. Both sides have been told.',
  resolve_cancel: 'Settled as cancelled. Both sides have been told.',
  evidence: 'Evidence pack taken.',
};

/** Why each evidence pack was made. */
const PACK: Record<string, string> = {
  open_dispute: 'When the dispute opened',
  pin_locked: 'When too many wrong PINs froze it',
  item_lock_timeout: "When the item amount wasn't locked in time",
  unreachable_timeout: 'When the customer stayed unreachable',
  admin_intervene: 'When staff stepped in',
  staff: 'Taken by staff',
};

const STOP: Record<string, string> = { pickup: 'Pickup', stop: 'Extra stop', dropoff: 'Drop-off' };

export default async function ErrandPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ done?: string }>;
}) {
  const { id } = await params;
  const done = DONE[(await searchParams).done ?? ''];
  const [me, chosen] = await Promise.all([getMe(), getCountry()]);
  let d: Detail;
  try {
    d = await api<Detail>(`/admin/errands/${encodeURIComponent(id)}`);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    throw error;
  }
  // The errand's own country, whichever one the admin is looking at: its currency, clock and categories.
  const country = me.countries.find((c) => c.code === d.errand.countryCode) ?? chosen;
  const categories = await getCategories(country.code);
  const naira = (kobo: number) => money(kobo, country.currency);
  const time = (iso: string) => dateTime(iso, country.timezone);
  const e = d.errand;
  const status = STATUS[e.status];
  // Only the actions this admin's role allows: stepping in needs errands, settling a dispute needs disputes.
  const actions = d.actions.filter((a) => me.permissions.includes(adminErrandPermission(a)));
  const canAct = actions.length > 0;
  // Taking another evidence pack needs either: whoever handles errands or disputes.
  const canSnapshot = me.permissions.includes('errands') || me.permissions.includes('disputes');

  /** The useful facts an event carried, in words. */
  const factsOf = (ev: Detail['events'][number]): ReactNode[] => {
    const out: ReactNode[] = [];
    const x = ev.data;
    if (typeof x.amountKobo === 'number') out.push(naira(x.amountKobo));
    if (typeof x.previousFeeKobo === 'number') out.push(`was ${naira(x.previousFeeKobo)}`);
    if (typeof x.reason === 'string') out.push(`“${x.reason}”`);
    if (typeof x.note === 'string') out.push(`“${x.note}”`);
    if (x.split && typeof x.split === 'object') {
      const s = x.split as Record<string, number>;
      out.push(
        `Split: agent ${naira(s.agentKobo ?? 0)}, Jiffo ${naira(s.jiffoKobo ?? 0)}, items to agent ${naira(
          s.itemsToAgentKobo ?? 0,
        )}, charged ${naira(s.chargeCustomerKobo ?? 0)}`,
      );
    }
    if (x.timer) out.push('by timer');
    return out;
  };

  return (
    <>
      <Link href="/errands" className="text-sm font-semibold text-ink-3 hover:text-ink">
        ← Errands
      </Link>
      {done ? (
        <div className="mt-3">
          <Notice tone="brand">{done}</Notice>
        </div>
      ) : null}
      <div className="mt-3 mb-6 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={status?.tone}>{status?.label ?? e.status}</Badge>
            <span className="text-[13px] text-ink-3">
              {categories.get(e.categoryKey) ?? e.categoryKey}
              {e.buy ? ' · buys items' : ''}
              {e.urgent ? ' · urgent' : ''} · requested {time(e.createdAt)}
            </span>
          </div>
          <h1 className="mt-2 max-w-3xl text-2xl leading-snug font-extrabold tracking-tight">{e.description}</h1>
          <p className="num mt-1 text-[13px] text-ink-3 select-all">{e.id}</p>
          {e.status === 'photo_pending' ? (
            <p className="mt-2 text-sm font-semibold">
              {e.releasePausedAt
                ? `Automatic approval paused since ${time(e.releasePausedAt)}`
                : e.releaseDueAt
                  ? `Approved automatically at ${time(e.releaseDueAt)}, unless the customer acts first`
                  : null}
            </p>
          ) : null}
          {d.flags.length ? (
            <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Flags">
              {d.flags.map((f) => (
                <li key={f.id}>
                  <Link href={`/flags?queue=${f.queue}&status=${f.status}&errand=${e.id}`}>
                    <Badge tone={f.status === 'cleared' ? 'neutral' : 'danger'}>
                      {f.label}
                      {f.status === 'open' ? ' · open' : f.status === 'confirmed' ? ' · fraud' : ' · cleared'}
                    </Badge>
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 space-y-6">
          <Card title="Timeline">
            <ol className="relative space-y-4 border-l-2 border-line pl-5">
              {d.events.map((ev) => (
                <li key={ev.id} className="relative">
                  <span
                    className={`absolute top-1.5 -left-[27px] size-3 rounded-full border-2 border-surface ${
                      ev.actorRole === 'admin' ? 'bg-ink' : ev.toStatus === 'disputed' ? 'bg-danger' : 'bg-chart'
                    }`}
                    aria-hidden="true"
                  />
                  <p className="font-semibold">{EVENT[ev.event] ?? ev.event}</p>
                  <p className="text-[13px] text-ink-3">
                    {time(ev.createdAt)} · {WHO[ev.actorRole] ?? ev.actorRole}
                    {ev.actorName ? ` (${ev.actorName})` : ''}
                  </p>
                  {factsOf(ev).length ? <p className="mt-0.5 text-sm text-ink-2">{factsOf(ev).join(' · ')}</p> : null}
                </li>
              ))}
            </ol>
          </Card>

          {d.errand.urgent ? (
            <Card title={`Offers (${d.offers.length})`}>
              {d.offers.length === 0 ? (
                <p className="text-sm text-ink-3">Not offered to anyone yet.</p>
              ) : (
                <ol className="space-y-3">
                  {d.offers.map((o) => {
                    const status = OFFER_STATUS[o.status];
                    return (
                      <li key={o.id} className="text-sm">
                        <p className="flex flex-wrap items-center gap-2">
                          <span className="text-ink-3">#{o.rank}</span>
                          <Link href={`/people/${o.agent.id}`} className="font-semibold underline">
                            {[o.agent.firstName, o.agent.lastName].filter(Boolean).join(' ') || 'No name yet'}
                          </Link>
                          <Badge tone={status.tone}>{status.label}</Badge>
                          {o.backToBack ? <Badge tone="neutral">Back to back</Badge> : null}
                          {o.paired ? <Badge tone="neutral">Two at once</Badge> : null}
                          {o.counts ? null : <Badge tone="neutral">Free to decline</Badge>}
                        </p>
                        <p className="mt-0.5 text-[13px] text-ink-2">
                          Score {Math.round(o.score * 100)} ({partsText(o.parts)}) ·{' '}
                          {(o.straightMeters / 1000).toFixed(1)} km, {duration(o.travelSeconds)} away
                          {o.travelEstimated ? ' (estimated)' : ''} · at {money(o.feeKobo)}
                        </p>
                        <p className="text-[13px] text-ink-3">
                          Offered {time(o.offeredAt)}
                          {answerText(o.status, o.offeredAt, o.answeredAt)
                            ? ` · ${answerText(o.status, o.offeredAt, o.answeredAt)}`
                            : ''}
                        </p>
                      </li>
                    );
                  })}
                </ol>
              )}
              {d.broadcasts.length ? (
                <div className="mt-4 border-t border-line pt-3">
                  <p className="text-sm font-semibold">
                    Open to everyone: {d.toldAgents} {d.toldAgents === 1 ? 'agent' : 'agents'} told
                    {d.toldAgents > d.broadcasts.length ? `, the first ${d.broadcasts.length} listed` : ''}
                  </p>
                  <ul className="mt-1.5 space-y-1 text-[13px] text-ink-2">
                    {d.broadcasts.map((b) => (
                      <li key={`${b.agent.id}-${b.feeKobo}`}>
                        <Link href={`/people/${b.agent.id}`} className="underline">
                          {[b.agent.firstName, b.agent.lastName].filter(Boolean).join(' ') || 'No name yet'}
                        </Link>{' '}
                        · {(b.straightMeters / 1000).toFixed(1)} km · at {money(b.feeKobo)} · {time(b.toldAt)}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </Card>
          ) : null}

          <Card title={`Chat (${d.chat.length})`}>
            <ChatList chat={d.chat} time={time} />
          </Card>

          <Card title={`Calls (${d.calls.length})`}>
            {d.calls.length === 0 ? (
              <p className="text-sm text-ink-3">No calls through Jiffo.</p>
            ) : (
              <ul className="space-y-1.5 text-sm">
                {d.calls.map((c) => (
                  <li key={c.id}>
                    {c.callerRole === 'customer' ? 'Customer called the agent' : 'Agent called the customer'}{' '}
                    <span className="text-ink-3">· {time(c.createdAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title={`GPS trail (${d.trail.points.length}${d.trail.more ? '+' : ''} positions)`}>
            {d.trail.points.length === 0 ? (
              <p className="text-sm text-ink-3">
                No positions kept. They are kept while the agent is out on the errand, and deleted after the days in
                Settings, Security, unless a dispute or flag is open.
              </p>
            ) : (
              <>
                <TrailMap points={d.trail.points} stops={d.stops} />
                <p className="mt-2 text-[13px] text-ink-3">
                  {time(d.trail.points[0]!.at)} to {time(d.trail.points.at(-1)!.at)}
                  {d.trail.points.some((p) => p.mocked)
                    ? ` · ${d.trail.points.filter((p) => p.mocked).length} the phone said were mocked, in red`
                    : ''}
                </p>
              </>
            )}
          </Card>

          <Card title={`Photos (${d.photos.length})`}>
            {d.photos.length === 0 ? (
              <p className="text-sm text-ink-3">No photos.</p>
            ) : (
              <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {d.photos.map((p, i) => (
                  <li key={i}>
                    <a
                      href={p.url}
                      target="_blank"
                      rel="noreferrer"
                      className="block overflow-hidden rounded-xl bg-surface-2"
                    >
                      <img
                        src={p.url}
                        alt={`${PHOTO[p.purpose] ?? p.purpose} photo`}
                        className="aspect-square w-full object-cover"
                      />
                    </a>
                    <p className="mt-1 text-[13px] text-ink-3">
                      {PHOTO[p.purpose] ?? p.purpose} · {WHO[p.from ?? ''] ?? '—'} · {time(p.createdAt)}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>

        <div className="space-y-6">
          {d.evidence.length || canSnapshot ? (
            <Card title="Evidence packs">
              {d.evidence.length === 0 ? (
                e.status === 'disputed' ? (
                  <Notice tone="warn">
                    No pack was made when this went into dispute. Take one now, before anything more changes.
                  </Notice>
                ) : (
                  <p className="text-sm text-ink-3">One is made when the errand goes into dispute.</p>
                )
              ) : (
                <ul className="space-y-2 text-sm">
                  {d.evidence.map((p) => (
                    <li key={p.id}>
                      <a
                        href={`/errands/${encodeURIComponent(e.id)}/evidence/${encodeURIComponent(p.id)}`}
                        className="font-semibold underline"
                      >
                        {PACK[p.reason] ?? p.reason}
                      </a>{' '}
                      <span className="text-ink-3">
                        · {time(p.createdAt)}
                        {p.takenBy ? ` · ${p.takenBy}` : ''}
                      </span>
                      <span className="num block truncate text-[12px] text-ink-3" title={p.sha256}>
                        SHA-256 {p.sha256}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {canSnapshot ? <EvidenceForm id={e.id} /> : null}
            </Card>
          ) : null}
          {canAct ? (
            <Card title="Support actions">
              {/* A new version (after any change) starts the form afresh with the actions allowed now. */}
              <ActionsForm
                key={e.version}
                id={e.id}
                version={e.version}
                actions={actions}
                facts={{
                  currency: country.currency,
                  heldFeeKobo: d.money.heldFeeKobo,
                  heldItemsKobo: d.money.heldItemsKobo,
                  agentKobo: d.money.standard.agentKobo,
                  jiffoKobo: d.money.standard.jiffoKobo,
                  chargeableKobo: d.money.chargeableKobo,
                  customerBalanceKobo: d.money.customerBalanceKobo,
                  paidWith: e.payWith,
                  paidKobo: d.money.paidKobo,
                  card: e.payWith === 'card' ? d.money.card : null,
                }}
              />
            </Card>
          ) : null}

          <Card title="People">
            <dl className="space-y-4">
              {[
                { role: 'Customer', p: d.customer, extra: null },
                {
                  role: 'Agent',
                  p: d.agent,
                  extra: d.agent ? `${d.agent.tier[0]!.toUpperCase()}${d.agent.tier.slice(1)} tier` : null,
                },
              ].map(({ role, p, extra }) => (
                <div key={role}>
                  <dt className="text-[13px] font-semibold text-ink-3">{role}</dt>
                  {p ? (
                    <dd>
                      <p className="font-bold">
                        <Link href={`/people/${p.id}`} className="hover:underline">
                          {nameOf(p)}
                        </Link>
                        {p.status === 'suspended' ? (
                          <span className="ml-2">
                            <Badge tone="danger">Suspended</Badge>
                          </span>
                        ) : null}
                      </p>
                      <p className="num text-sm">
                        <a href={`tel:${p.phone}`} className="underline">
                          {p.phone}
                        </a>
                        {extra ? <span className="text-ink-3"> · {extra}</span> : null}
                      </p>
                    </dd>
                  ) : (
                    <dd className="text-ink-3">None yet</dd>
                  )}
                </div>
              ))}
            </dl>
          </Card>

          <Card title="Route">
            <ol className="space-y-3">
              {d.stops.map((s) => (
                <li key={s.seq}>
                  <p className="text-[13px] font-semibold text-ink-3">{STOP[s.kind] ?? s.kind}</p>
                  <p className="text-sm">
                    {s.label ? <span className="font-semibold">{s.label} · </span> : null}
                    {s.address}
                  </p>
                </li>
              ))}
            </ol>
          </Card>

          <Card title="Money">
            <dl className="num grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <dt className="text-ink-3">Agent fee</dt>
              <dd className="text-right font-semibold">{naira(e.feeKobo)}</dd>
              <dt className="text-ink-3">Service fee</dt>
              <dd className="text-right font-semibold">{naira(e.serviceFeeKobo)}</dd>
              {e.itemAmountKobo ? (
                <>
                  <dt className="text-ink-3">Item amount</dt>
                  <dd className="text-right font-semibold">{naira(e.itemAmountKobo)}</dd>
                </>
              ) : null}
              <dt className="text-ink-3">Paid with</dt>
              <dd className="text-right font-semibold">
                {e.payWith === 'card' ? (d.money.card ? cardName(d.money.card) : 'Card') : PAID_WITH[e.payWith]}
              </dd>
              <dt className="text-ink-3">Held now</dt>
              <dd className="text-right font-bold">{naira(d.money.heldFeeKobo + d.money.heldItemsKobo)}</dd>
              {d.money.paidKobo > 0 ? (
                <>
                  <dt className="text-ink-3">Paid, not held</dt>
                  <dd className="text-right font-semibold">{naira(d.money.paidKobo)}</dd>
                </>
              ) : null}
            </dl>
            <h3 className="mt-5 mb-2 text-[13px] font-semibold text-ink-3">Every movement</h3>
            {d.money.journal.length === 0 ? (
              <p className="text-sm text-ink-3">No money has moved.</p>
            ) : (
              <ol className="space-y-3">
                {d.money.journal.map((j) => (
                  <li key={j.id} className="rounded-xl bg-surface-2 p-3">
                    <p className="flex justify-between gap-2 text-sm font-bold">
                      {j.kind === 'settle' && j.data.resolution ? 'Settled by support' : (JOURNAL[j.kind] ?? j.kind)}
                      <span className="font-normal text-ink-3">{time(j.createdAt)}</span>
                    </p>
                    <ul className="num mt-1.5 space-y-0.5 text-[13px]">
                      {j.postings.map((p, i) => (
                        <li key={i} className="flex justify-between gap-2">
                          <span className="text-ink-2">{ACCOUNT[p.account] ?? p.account}</span>
                          <span className={p.amountKobo >= 0 ? 'text-brand-ink' : 'text-ink-2'}>
                            {p.amountKobo >= 0 ? '+' : '−'}
                            {naira(Math.abs(p.amountKobo))}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ol>
            )}
          </Card>

          {d.ratings.length ? (
            <Card title="Ratings">
              <ul className="space-y-2 text-sm">
                {d.ratings.map((r) => (
                  <li key={r.raterRole}>
                    <span className="font-semibold">{WHO[r.raterRole]}</span> gave {r.stars}/5
                    {r.comment ? <span className="text-ink-2"> · “{r.comment}”</span> : null}
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </div>
      </div>
    </>
  );
}
