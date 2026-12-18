/**
 * The errand lifecycle. Every state, every event and who may trigger it lives here, once.
 * The backend runs every change through `nextState`, and the apps use `allowedEvents`
 * to decide which buttons to show.
 */

export const ERRAND_STATES = [
  'requested', // waiting for an agent: pushed to nearby agents if urgent, otherwise on the board
  'awaiting_payment', // not paid for yet: sent to be paid from the bank, or its card turned down; off the board until paid
  'accepted', // an agent accepted; the fee is held; new prices are allowed until Start service
  'started', // the agent tapped Start service; the fee is fixed
  'item_pending', // purchase errands: the item amount was sent with photos, waiting for the customer to lock it
  'items_locked', // purchase errands: the customer locked the item amount; the agent is on the way
  'delivered', // the agent marked it delivered; the customer can now see their PIN
  'photo_pending', // the agent sent a drop-off photo; waiting for the customer's approval
  'unreachable', // the agent marked the customer unreachable; the redelivery window is running
  'disputed', // admin decides
  'completed',
  'cancelled',
  'expired',
] as const;
export type ErrandState = (typeof ERRAND_STATES)[number];

export const TERMINAL_STATES: ReadonlySet<ErrandState> = new Set(['completed', 'cancelled', 'expired']);

/**
 * How a customer pays for an errand: with a saved card, charged whenever the errand needs money; or from their bank,
 * by a transfer to a one-time account number or a USSD code, paid before it goes out to agents. `wallet` is the
 * customer wallet of before, kept for errands paid from it: customers have no wallet now.
 */
export const PAY_WITH = ['wallet', 'card', 'transfer', 'ussd'] as const;
export type PayWith = (typeof PAY_WITH)[number];

/** How a new errand can be paid for: never from a wallet. */
export const PAY_WITH_NOW = ['card', 'transfer', 'ussd'] as const satisfies readonly PayWith[];

/**
 * Paid from the customer's bank, which nobody can charge again: paid before it goes out, and anything more it needs
 * on the way is paid when the customer is asked.
 */
export const paidFromBank = (payWith: PayWith) => payWith === 'transfer' || payWith === 'ussd';

/** Waiting for an agent, with none yet and nothing held: looking for one, or for the customer to pay. */
export const WAITING_STATES = ['requested', 'awaiting_payment'] as const satisfies readonly ErrandState[];
export const isWaiting = (status: ErrandState) => (WAITING_STATES as readonly ErrandState[]).includes(status);

/** The agent is out doing the errand: their app shares where they are, and the customer can see it. */
export const AGENT_OUT_STATES = [
  'accepted',
  'started',
  'item_pending',
  'items_locked',
  'delivered',
  'photo_pending',
  'unreachable',
] as const satisfies readonly ErrandState[];

/**
 * The customer and agent can call each other through Jiffo while the agent is out on the errand, until it
 * ends. In a dispute, support talks to each side instead.
 */
export const CALLABLE_STATES: ReadonlySet<ErrandState> = new Set(AGENT_OUT_STATES);

export type Actor = 'customer' | 'agent' | 'system' | 'admin';

export interface TransitionContext {
  actor: Actor;
  /** The errand includes buying items (the "Agent buys items" switch). */
  buy: boolean;
  /** A new price from the agent is waiting for the customer's answer. */
  pendingOffer: boolean;
  /** Support paused the automatic approval of the drop-off photo (docs/security-plan.md, X2). */
  releasePaused?: boolean;
}

interface Rule {
  from: readonly ErrandState[];
  to: ErrandState | ((ctx: TransitionContext) => ErrandState);
  actors: readonly Actor[];
  /** Returns a reason when the event is not allowed right now, or null. */
  guard?: (ctx: TransitionContext, from: ErrandState) => string | null;
}

const IN_PROGRESS = ['started', 'item_pending', 'items_locked', 'delivered', 'photo_pending', 'unreachable'] as const;

export const ERRAND_EVENTS = {
  accept: { from: ['requested'], to: 'accepted', actors: ['agent'] },
  expire: { from: ['requested'], to: 'expired', actors: ['system'] },
  cancel: { from: ['requested', 'awaiting_payment', 'accepted'], to: 'cancelled', actors: ['customer'] },
  /** The agent leaves before starting; the errand goes back to matching. */
  withdraw: { from: ['accepted'], to: 'requested', actors: ['agent'] },
  /**
   * While it waits for an agent, the customer raises the fee to draw one in. Nothing is held yet. On an
   * urgent errand this starts the urgent window again, like sending it afresh.
   */
  raise_fee: { from: ['requested'], to: 'requested', actors: ['customer'] },
  /**
   * An agent accepted but the errand couldn't be paid for: its card was turned down, or its bank asked the
   * customer to confirm with nobody there to. Off the board until the customer pays.
   */
  payment_failed: { from: ['requested'], to: 'awaiting_payment', actors: ['system'] },
  /**
   * Paid: out to agents, or back, the money kept with the errand for whoever accepts. An errand paid from the bank
   * starts waiting for its payment, and goes out only once it is in.
   */
  payment_received: { from: ['awaiting_payment'], to: 'requested', actors: ['system'] },
  /** Not paid in time: closed. */
  payment_timeout: { from: ['awaiting_payment'], to: 'expired', actors: ['system'] },

  send_offer: {
    from: ['accepted'],
    to: 'accepted',
    actors: ['agent'],
    guard: (c) => (c.pendingOffer ? 'A new price is already waiting for an answer' : null),
  },
  accept_offer: {
    from: ['accepted'],
    to: 'accepted',
    actors: ['customer'],
    guard: (c) => (c.pendingOffer ? null : 'There is no new price to answer'),
  },
  /** The customer declines the new price and keeps the agent at the old price. */
  decline_offer: {
    from: ['accepted'],
    to: 'accepted',
    actors: ['customer'],
    guard: (c) => (c.pendingOffer ? null : 'There is no new price to answer'),
  },
  /** "Get new agent": the session ends and the errand goes back to matching, with no cancellation fee. */
  release_agent: { from: ['accepted'], to: 'requested', actors: ['customer'] },
  /**
   * A scheduled errand's agent isn't online a few minutes before its start (docs/matching.md, M12): it is taken back
   * and sent as urgent, and counts against them as leaving it.
   */
  take_back: { from: ['accepted'], to: 'requested', actors: ['system'] },

  start: {
    from: ['accepted'],
    to: 'started',
    actors: ['agent'],
    guard: (c) => (c.pendingOffer ? 'Wait for the customer to answer the new price' : null),
  },

  send_item_amount: {
    from: ['started'],
    to: 'item_pending',
    actors: ['agent'],
    guard: (c) => (c.buy ? null : 'This errand does not include buying items'),
  },
  lock_item_amount: { from: ['item_pending'], to: 'items_locked', actors: ['customer'] },
  /** The customer did not lock the item amount in time: admin decides who bears the cost. */
  item_lock_timeout: { from: ['item_pending'], to: 'disputed', actors: ['system'] },

  mark_delivered: {
    from: ['started', 'items_locked'],
    to: 'delivered',
    actors: ['agent'],
    guard: (c, from) =>
      from === 'started' && c.buy ? 'Send the item amount and wait for it to be locked first' : null,
  },
  confirm_pin: { from: ['delivered'], to: 'completed', actors: ['agent'] },
  send_dropoff_photo: { from: ['delivered'], to: 'photo_pending', actors: ['agent'] },
  approve_photo: { from: ['photo_pending'], to: 'completed', actors: ['customer'] },
  auto_release: {
    from: ['photo_pending'],
    to: 'completed',
    actors: ['system'],
    guard: (c) => (c.releasePaused ? 'Support paused the automatic approval' : null),
  },
  /**
   * Support stops the drop-off photo's automatic approval while they look into it, and starts it again with the
   * time that was left (X2). The customer can still approve it, or open a dispute, meanwhile.
   */
  pause_release: {
    from: ['photo_pending'],
    to: 'photo_pending',
    actors: ['admin'],
    guard: (c) => (c.releasePaused ? 'The automatic approval is already paused' : null),
  },
  resume_release: {
    from: ['photo_pending'],
    to: 'photo_pending',
    actors: ['admin'],
    guard: (c) => (c.releasePaused ? null : 'The automatic approval isn’t paused'),
  },

  report_unreachable: { from: ['delivered'], to: 'unreachable', actors: ['agent'] },
  /** Redelivery at the same agreed fee. */
  redeliver: {
    from: ['unreachable'],
    to: (c) => (c.buy ? 'items_locked' : 'started'),
    actors: ['customer', 'admin'],
  },
  unreachable_timeout: { from: ['unreachable'], to: 'disputed', actors: ['system'] },

  open_dispute: { from: IN_PROGRESS, to: 'disputed', actors: ['customer', 'agent'] },
  // The last wrong hand-off PIN freezes both escrows for support: nothing is paid or given back by itself.
  pin_locked: { from: ['delivered'], to: 'disputed', actors: ['system'] },
  // Admin can freeze the escrows at any point while money is held: only admin moves it from disputed.
  admin_intervene: { from: AGENT_OUT_STATES, to: 'disputed', actors: ['admin'] },
  resolve_complete: { from: ['disputed'], to: 'completed', actors: ['admin'] },
  resolve_cancel: { from: ['disputed'], to: 'cancelled', actors: ['admin'] },
  /**
   * Support closes an errand still waiting for an agent, for example when its customer is suspended; the
   * system does when it suspends the account itself (an agent's failed selfie checks, on the same account).
   */
  admin_cancel: { from: ['requested', 'awaiting_payment'], to: 'cancelled', actors: ['admin', 'system'] },
} as const satisfies Record<string, Rule>;

export type ErrandEvent = keyof typeof ERRAND_EVENTS;
export const ERRAND_EVENT_NAMES = Object.keys(ERRAND_EVENTS) as ErrandEvent[];

export type TransitionErrorCode = 'unknown_event' | 'invalid_state' | 'not_allowed' | 'blocked';

export class TransitionError extends Error {
  constructor(
    readonly code: TransitionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TransitionError';
  }
}

export function isErrandEvent(value: string): value is ErrandEvent {
  return Object.prototype.hasOwnProperty.call(ERRAND_EVENTS, value);
}

/** Works out the state after `event`, or throws a TransitionError explaining why it is not allowed. */
export function nextState(from: ErrandState, event: string, ctx: TransitionContext): ErrandState {
  if (!isErrandEvent(event)) throw new TransitionError('unknown_event', `Unknown errand event: ${event}`);
  const rule: Rule = ERRAND_EVENTS[event];
  if (!rule.actors.includes(ctx.actor)) {
    throw new TransitionError('not_allowed', `A ${ctx.actor} cannot ${event.replace(/_/g, ' ')}`);
  }
  if (!rule.from.includes(from)) {
    throw new TransitionError('invalid_state', `Cannot ${event.replace(/_/g, ' ')} while the errand is ${from}`);
  }
  const blocked = rule.guard?.(ctx, from);
  if (blocked) throw new TransitionError('blocked', blocked);
  return typeof rule.to === 'function' ? rule.to(ctx) : rule.to;
}

/** The events this actor may trigger now: the apps use this to decide which actions to show. */
export function allowedEvents(from: ErrandState, ctx: TransitionContext): ErrandEvent[] {
  return ERRAND_EVENT_NAMES.filter((event) => {
    try {
      nextState(from, event, ctx);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * How long until a drop-off photo is approved by itself, for people (X1, X3): "22 hours", to the nearest hour,
 * and "less than an hour" in its last hour.
 */
export function releaseIn(dueAt: Date | string, now = Date.now()): string {
  const ms = new Date(dueAt).getTime() - now;
  if (!(ms >= 3_600_000)) return 'less than an hour';
  const hours = Math.round(ms / 3_600_000);
  return hours === 1 ? '1 hour' : `${hours} hours`;
}

/** The customer sees their hand-off PIN only once the agent has marked the errand delivered. */
export function canRevealPin(state: ErrandState): boolean {
  return state === 'delivered';
}
