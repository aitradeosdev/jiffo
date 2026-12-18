import { Inject, Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { MESSAGING, type MessagingAdapter } from '../adapters/messaging';
import { DB, type Db } from '../db/database.module';
import { errands, users } from '../db/schema';
import { formatNaira, releaseIn, TERMINAL_STATES, type CountrySettings, type ErrandEvent } from '@jiffo/shared';
import { ChatService } from '../chat/chat.service';
import { PushService } from '../push/push.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { RiskFlagsService } from '../risk/risk-flags.service';
import type { ErrandRow } from './errand-view';

export interface TransitionResult {
  before: ErrandRow;
  after: ErrandRow;
  event: ErrandEvent;
  record: Record<string, unknown>;
  settings: CountrySettings;
}

type Party = 'customer' | 'agent';
const FUNDS_LOW_EVERY_MS = 10 * 60_000;
interface Note {
  /** Who gets the push notification: one side, or both when support acted. */
  to: Party | 'both';
  title: string;
  body: string;
  /** Also written in the chat as a timeline note. */
  chat?: string;
}

const amount = (r: Record<string, unknown>) => formatNaira(Number(r.amountKobo ?? 0));
/** What each event tells the other side. Events missing here only update the screens. */
function noteFor(event: ErrandEvent, r: TransitionResult): Note | null {
  switch (event) {
    case 'accept':
      return {
        to: 'customer',
        title: 'Agent on the way',
        body: 'An agent accepted your errand.',
        chat: 'Agent accepted the errand',
      };
    case 'withdraw':
      return {
        to: 'customer',
        title: 'Finding another agent',
        body: 'Your agent could not continue. We are finding you another.',
      };
    case 'release_agent':
      return { to: 'agent', title: 'Errand released', body: 'The customer asked for a different agent.' };
    case 'take_back':
      return {
        to: 'customer',
        title: 'Finding another agent',
        body: "Your agent wasn't online in time for your scheduled errand. We're finding you another now.",
      };
    case 'cancel':
      return r.before.agentId
        ? { to: 'agent', title: 'Errand cancelled', body: 'The customer cancelled the errand.' }
        : null;
    case 'expire':
      return {
        to: 'customer',
        title: 'No agent found',
        body: 'No agent took your urgent errand in time. Try again or raise the fee.',
      };
    case 'send_offer':
      return {
        to: 'customer',
        title: 'New price',
        body: `Your agent proposed ${amount(r.record)}.`,
        chat: `New price proposed: ${amount(r.record)}`,
      };
    case 'accept_offer':
      return {
        to: 'agent',
        title: 'Price accepted',
        body: `The customer accepted ${amount(r.record)}.`,
        chat: `New price accepted: ${amount(r.record)}`,
      };
    case 'decline_offer':
      return {
        to: 'agent',
        title: 'Price declined',
        body: 'The customer kept the original fee.',
        chat: 'New price declined',
      };
    case 'start':
      return {
        to: 'customer',
        title: 'Errand started',
        body: 'Your agent started the errand.',
        chat: 'Errand started',
      };
    case 'send_item_amount':
      return {
        to: 'customer',
        title: 'Lock the item amount',
        body: `Items cost ${amount(r.record)}. Check the photos and lock it.`,
        chat: `Item amount sent: ${amount(r.record)}`,
      };
    case 'lock_item_amount':
      return {
        to: 'agent',
        title: 'Item amount locked',
        body: 'You can head to the drop-off.',
        chat: 'Item amount locked',
      };
    case 'item_lock_timeout':
      return {
        to: 'agent',
        title: 'Item amount not locked',
        body: 'The customer did not lock the item amount in time. Support will step in.',
      };
    case 'mark_delivered':
      return {
        to: 'customer',
        title: 'Your agent has arrived',
        body: 'Open Jiffo to see your hand-off PIN.',
        chat: 'Marked as delivered',
      };
    case 'confirm_pin':
      return {
        to: 'customer',
        title: 'Errand complete',
        body: 'Hand-off confirmed with your PIN.',
        chat: 'Hand-off confirmed',
      };
    case 'send_dropoff_photo':
      return {
        to: 'customer',
        title: 'Drop-off photo',
        body: 'Your agent left the items. Check the photo and approve it.',
        chat: 'Drop-off photo sent',
      };
    case 'approve_photo':
      return {
        to: 'agent',
        title: 'Drop-off approved',
        body: 'The customer approved the drop-off.',
        chat: 'Drop-off approved',
      };
    case 'auto_release':
      return { to: 'agent', title: 'Errand complete', body: 'The drop-off was approved automatically.' };
    case 'report_unreachable':
      return {
        to: 'customer',
        title: 'We could not reach you',
        body: 'Your agent is at the drop-off. Ask for redelivery in the app.',
        chat: 'Customer unreachable',
      };
    case 'redeliver':
      return r.record.by === 'support'
        ? {
            to: 'both',
            title: 'Redelivery arranged',
            body: 'Jiffo support arranged a redelivery at the same fee.',
            chat: 'Support arranged a redelivery',
          }
        : {
            to: 'agent',
            title: 'Redelivery',
            body: 'The customer asked for redelivery.',
            chat: 'Redelivery requested',
          };
    case 'admin_cancel':
      return {
        to: 'customer',
        title: 'Errand cancelled',
        body: 'Jiffo support cancelled this errand before an agent took it. Anything you paid goes back to you.',
      };
    case 'payment_failed':
      if (r.record.reason === 'needs_action') {
        return {
          to: 'customer',
          title: 'Confirm your payment',
          body: 'An agent is ready, but your bank wants you to confirm the payment. Pay in the app to get them.',
        };
      }
      // Paid from the bank, and short of what the errand now costs.
      if (r.record.reason === 'not_paid') {
        return {
          to: 'customer',
          title: 'Pay the rest to get your agent',
          body: "An agent is ready, but what you've paid doesn't cover the errand. Pay the rest in the app to get them.",
        };
      }
      return {
        to: 'customer',
        title: 'Your card was declined',
        body: "An agent is ready, but your card didn't go through. Pay with another card to get them.",
      };
    case 'payment_timeout':
      return {
        to: 'customer',
        title: 'Errand closed',
        body: "Your errand wasn't paid for in time, so we closed it. Send it again when you're ready.",
      };
    case 'pin_locked':
      return {
        to: 'both',
        title: 'Held for support',
        body: 'Too many wrong PINs were entered. Your money stays held while Jiffo support looks at this errand.',
        chat: 'Too many wrong PINs. Support is looking at this errand; the money stays held until they decide.',
      };
    case 'admin_intervene':
      return {
        to: 'both',
        title: 'Support is reviewing this errand',
        body: 'Jiffo support stepped in. Your money stays held until they decide.',
        chat: 'Support stepped in and is reviewing this errand',
      };
    case 'resolve_complete':
      return {
        to: 'both',
        title: 'Errand settled by support',
        body: 'Jiffo support marked this errand complete. Check your wallet for the details.',
        chat: 'Support settled this errand as complete',
      };
    case 'resolve_cancel':
      return {
        to: 'both',
        title: 'Errand settled by support',
        body: 'Jiffo support cancelled this errand. Check your wallet for the details.',
        chat: 'Support settled this errand as cancelled',
      };
    case 'pause_release':
      return {
        to: 'both',
        title: 'Approval paused',
        body: 'Jiffo support paused the automatic approval of the drop-off while they check it. The money stays held.',
        chat: 'Support paused the automatic approval of the drop-off',
      };
    case 'resume_release':
      return {
        to: 'both',
        title: 'Approval timer running again',
        body: `The drop-off is approved automatically in ${r.after.releaseDueAt ? releaseIn(r.after.releaseDueAt) : 'a while'} unless the customer reports a problem.`,
        chat: 'Support started the automatic approval of the drop-off again',
      };
    case 'open_dispute':
      return {
        to: r.record.by === 'customer' ? 'agent' : 'customer',
        title: 'Dispute opened',
        body: 'Support will review this errand.',
        chat: 'Dispute opened. Support will review it.',
      };
    default:
      return null;
  }
}

/** After an errand changes: updates open screens, opens and closes the chat, writes chat notes, sends pushes. */
@Injectable()
export class ErrandNotifier {
  private readonly logger = new Logger(ErrandNotifier.name);
  private readonly fundsLowSentAt = new Map<string, number>();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly realtime: RealtimeGateway,
    private readonly chat: ChatService,
    private readonly push: PushService,
    private readonly risk: RiskFlagsService,
    @Inject(MESSAGING) private readonly sms: MessagingAdapter,
  ) {}

  /**
   * Reminds the customer that a drop-off photo waits for them, by push and SMS (X3): what to do, and when it
   * is approved by itself. Each goes on its own, so a failed one never stops the other.
   */
  async remindRelease(errand: ErrandRow, dueAt: Date) {
    const left = releaseIn(dueAt);
    const body = `Your agent left your items and sent a drop-off photo. Check it in Jiffo and approve it, or report a problem. It's approved automatically in ${left} and your agent is paid.`;
    // One SMS, not two: each reminder is a paid text.
    const text = `Jiffo: Check your drop-off photo in the app and approve it, or report a problem. Approved automatically in ${left}.`;
    const [customer] = await this.db.select({ phone: users.phone }).from(users).where(eq(users.id, errand.customerId));
    const sent = await Promise.allSettled([
      this.push.notifyUser(errand.customerId, 'customer', {
        title: 'Check your drop-off photo',
        body,
        data: { type: 'errand.release_reminder', errandId: errand.id },
      }),
      customer ? this.sms.sendText(customer.phone, text) : Promise.resolve(),
    ]);
    for (const r of sent) {
      if (r.status === 'rejected') this.logger.warn(`A reminder for ${errand.id} didn't go: ${String(r.reason)}`);
    }
  }

  /**
   * A scheduled errand's agent isn't online when they should be (docs/matching.md, M12): what to do, and when it
   * goes to someone else.
   */
  async goOnlineReminder(errand: ErrandRow, agentId: string, startsAt: string, takeBackMinutes: number) {
    await this.push
      .notifyUser(agentId, 'agent', {
        title: 'Go online for your scheduled errand',
        body: `It starts at ${startsAt}. Go online now: if you aren't online ${takeBackMinutes} minutes before, it goes to another agent.`,
        data: { type: 'errand.go_online', errandId: errand.id },
      })
      .catch((error: Error) => this.logger.warn(`Go-online reminder for ${errand.id} failed: ${error.message}`));
  }

  /** The agent wasn't online in time, so the scheduled errand went to another (M12). */
  async takenBack(errand: ErrandRow, agentId: string) {
    await this.push
      .notifyUser(agentId, 'agent', {
        title: 'Scheduled errand taken back',
        body: "You weren't online in time, so it went to another agent. It counts as leaving an errand.",
        data: { type: 'errand.taken_back', errandId: errand.id },
      })
      .catch((error: Error) => this.logger.warn(`Telling ${agentId} of a take-back failed: ${error.message}`));
  }

  /** No agent yet (docs/matching.md, M8): would the customer raise the fee to reach more, or keep waiting? */
  async raisePrompt(errand: ErrandRow) {
    await this.push
      .notifyUser(errand.customerId, 'customer', {
        title: 'No agent yet',
        body: 'Raising your fee makes your errand worth more to agents nearby. Or keep waiting: it stays open.',
        data: { type: 'errand.raise_prompt', errandId: errand.id },
      })
      .catch((error: Error) => this.logger.warn(`Raise prompt for ${errand.id} failed: ${error.message}`));
  }

  /**
   * A payment toward the errand was recorded. The errand may be just as it was (a tip, part of what was asked, a
   * change that no longer stands), so its customer's screen is told to look again for what it still waits on.
   */
  paymentRecorded(errandId: string, customerId: string) {
    this.realtime.toUser(customerId, 'customer', 'errand.payment', { errandId });
  }

  /** The customer's tip reached the agent: paid by card or from the bank, and now recorded. */
  async tipped(errandId: string, amountKobo: number) {
    try {
      const [errand] = await this.db.select({ agentId: errands.agentId }).from(errands).where(eq(errands.id, errandId));
      if (!errand?.agentId) return;
      await this.push.notifyUser(errand.agentId, 'agent', {
        title: 'You got a tip',
        body: `${formatNaira(amountKobo)} from your customer.`,
        data: { type: 'wallet.tip', errandId },
      });
    } catch (error) {
      this.logger.warn(`Tip push for ${errandId} failed: ${(error as Error).message}`);
    }
  }

  /**
   * An agent is ready, but the wallet no longer covers the errand. Sent at most once per errand every
   * 10 minutes, however many agents try, and it never turns the agent's answer into a different error.
   */
  async customerFundsLow(errandId: string) {
    const last = this.fundsLowSentAt.get(errandId) ?? 0;
    if (Date.now() - last < FUNDS_LOW_EVERY_MS) return;
    if (this.fundsLowSentAt.size > 10_000) this.fundsLowSentAt.clear();
    this.fundsLowSentAt.set(errandId, Date.now());
    try {
      const [errand] = await this.db
        .select({ customerId: errands.customerId })
        .from(errands)
        .where(eq(errands.id, errandId));
      if (!errand) return;
      // Only an errand paid from a wallet of before: customers have no wallet to add money to now.
      await this.push.notifyUser(errand.customerId, 'customer', {
        title: "Your wallet can't pay for your errand",
        body: 'An agent wants to take it, but your wallet is short. Cancel it and send it again with a card or transfer.',
        data: { type: 'wallet.low', errandId },
      });
    } catch (error) {
      this.logger.warn(`Low-funds push for ${errandId} failed: ${(error as Error).message}`);
    }
  }

  /**
   * The errand carried with this one changed (docs/matching.md, M13): taken, delivered or ended. Its own version
   * didn't, so its screens are told to look again, for the stops and the customer's note.
   */
  alongsideChanged(errand: { id: string; customerId: string; agentId: string | null }) {
    const update = { errandId: errand.id };
    this.realtime.toErrand(errand.id, 'errand.alongside', update);
    this.realtime.toUser(errand.customerId, 'customer', 'errand.alongside', update);
    if (errand.agentId) this.realtime.toUser(errand.agentId, 'agent', 'errand.alongside', update);
  }

  async transitioned(r: TransitionResult) {
    // Pairings and finished errands are checked for fraud flags beside this (E6).
    this.risk.errandChanged(r.before, r.after);
    try {
      await this.run(r);
    } catch (error) {
      // The errand change is already saved; a failed notification must not undo or fail it.
      this.logger.warn(`Notifying ${r.event} on ${r.after.id} failed: ${(error as Error).message}`);
    }
  }

  private async run(r: TransitionResult) {
    const { before, after, event } = r;
    const agentId = after.agentId ?? before.agentId;

    if (event === 'accept' && after.agentId) {
      await this.chat.open({ errandId: after.id, customerId: after.customerId, agentId: after.agentId });
    }

    const note = noteFor(event, r);
    if (note?.chat && agentId) await this.chat.system(after.id, agentId, note.chat, { event });

    // Agents watching the board around it see it come on, go off (taken, cancelled, expired) or change (M11).
    if (before.status === 'requested' && after.status !== 'requested') this.realtime.boardChanged(after.id, 'removed');
    else if (before.status !== 'requested' && after.status === 'requested')
      this.realtime.boardChanged(after.id, 'added');
    else if (after.status === 'requested' && after.feeKobo !== before.feeKobo) {
      this.realtime.boardChanged(after.id, 'changed');
    }

    const update = { errandId: after.id, status: after.status, version: after.version, event };
    this.realtime.toErrand(after.id, 'errand.updated', update);
    this.realtime.toUser(after.customerId, 'customer', 'errand.updated', update);
    if (agentId) this.realtime.toUser(agentId, 'agent', 'errand.updated', update);

    if ((event === 'withdraw' || event === 'release_agent' || event === 'take_back') && before.agentId) {
      await this.chat.closeOpen(after.id);
      this.realtime.removeFromErrand(before.agentId, 'agent', after.id);
    }
    if (TERMINAL_STATES.has(after.status)) await this.chat.closeOpen(after.id);

    if (note) {
      const parties: Party[] = note.to === 'both' ? ['customer', 'agent'] : [note.to];
      // Each side on its own, so one failed push never stops the other.
      const sent = await Promise.allSettled(
        parties.map((party) => {
          const userId = party === 'customer' ? after.customerId : agentId;
          if (!userId) return Promise.resolve();
          return this.push.notifyUser(userId, party, {
            title: note.title,
            body: note.body,
            data: { type: 'errand.updated', errandId: after.id, event, status: after.status },
          });
        }),
      );
      for (const r of sent) {
        if (r.status === 'rejected') this.logger.warn(`Push for ${event} on ${after.id} failed: ${String(r.reason)}`);
      }
    }
  }
}
