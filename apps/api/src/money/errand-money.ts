import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { holdsEarnings, type AgentTier } from '@jiffo/shared';
import type { Tx } from '../db/database.module';
import { earningHolds, journalEntries, payments, refunds, type errands } from '../db/schema';
import { transfer, type AccountRef, type LedgerService } from './ledger.service';

type ErrandRow = typeof errands.$inferSelect;

const HOUR_MS = 3_600_000;

/** What a customer paying by card has paid toward an errand and isn't held in its escrows now. */
export const errandPaid = (errandId: string): AccountRef => ({ type: 'errand_paid', ownerId: errandId });

/** An errand paid by card is short of what a change to it takes: its card is charged, and the change tried again. */
export class NeedsFunding extends Error {
  constructor(
    readonly shortKobo: number,
    /** The errand's version and what it held toward itself when found short: a charge only if both still stand. */
    readonly seen: { version: number; paidKobo: number },
  ) {
    super(`The errand is ${shortKobo} kobo short`);
    this.name = 'NeedsFunding';
  }
}

/**
 * Gives back what an errand paid by card holds and no longer needs, to the cards it was paid with: against its
 * payments, newest first, each up to what hasn't gone back from it already. Owed to the customer until the
 * provider has it back with them (refunds_in_transit); the recurring payments run sends the refunds.
 */
export async function refundErrandPaid(
  tx: Tx,
  ledger: LedgerService,
  input: { errand: Pick<ErrandRow, 'id' | 'countryCode'>; currency: string; key: string },
) {
  const { errand } = input;
  const leftKobo = await ledger.balance(tx, errandPaid(errand.id), errand.countryCode);
  if (leftKobo <= 0) return 0;
  const paid = await tx
    .select({ id: payments.id, userId: payments.userId, provider: payments.provider, paidKobo: payments.paidKobo })
    .from(payments)
    .where(and(eq(payments.errandId, errand.id), eq(payments.status, 'succeeded')))
    .orderBy(desc(payments.completedAt), desc(payments.createdAt));
  const given = paid.length
    ? await tx
        .select({ paymentId: refunds.paymentId, kobo: sql<string>`sum(${refunds.amountKobo})` })
        .from(refunds)
        .where(
          inArray(
            refunds.paymentId,
            paid.map((p) => p.id),
          ),
        )
        .groupBy(refunds.paymentId)
    : [];
  const back = new Map(given.map((g) => [g.paymentId, Number(g.kobo)]));
  let rest = leftKobo;
  const rows: Array<typeof refunds.$inferInsert> = [];
  for (const p of paid) {
    const take = Math.min((p.paidKobo ?? 0) - (back.get(p.id) ?? 0), rest);
    if (take <= 0) continue;
    rows.push({
      paymentId: p.id,
      userId: p.userId,
      countryCode: errand.countryCode,
      provider: p.provider,
      amountKobo: take,
      reason: 'errand',
    });
    rest -= take;
    if (rest === 0) break;
  }
  // Only card payments put money here, so there is always a payment to give it back from.
  if (rest > 0) throw new Error(`Errand ${errand.id} holds ${rest} kobo paid by no payment left to refund`);
  const posted = await ledger.post(tx, {
    key: input.key,
    kind: 'errand_refund',
    countryCode: errand.countryCode,
    currency: input.currency,
    errandId: errand.id,
    movements: [transfer(errandPaid(errand.id), { type: 'refunds_in_transit' }, leftKobo)],
  });
  if (!posted) return 0;
  await tx.insert(refunds).values(rows);
  return leftKobo;
}

/** The ledger key of an errand's tip: one per errand. */
const tipKey = (errandId: string) => `errand:${errandId}:tip`;

/** Whether the errand's agent was tipped. */
export async function isTipped(db: Tx, errandId: string) {
  const [tip] = await db
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(eq(journalEntries.key, tipKey(errandId)));
  return !!tip;
}

/**
 * A tip for the errand's agent from `from`, wholly theirs, on the same timing as their earnings. False when the
 * errand was tipped already: one tip per errand.
 */
export async function tipAgent(
  tx: Tx,
  ledger: LedgerService,
  input: {
    errand: Pick<ErrandRow, 'id' | 'countryCode'> & { agentId: string };
    from: AccountRef;
    amountKobo: number;
    currency: string;
    tier: AgentTier;
    holdHours: number;
  },
) {
  const { errand } = input;
  const hold = holdsEarnings(input.tier);
  const posted = await ledger.post(tx, {
    key: tipKey(errand.id),
    kind: 'tip',
    countryCode: errand.countryCode,
    currency: input.currency,
    errandId: errand.id,
    movements: [
      transfer(
        input.from,
        { type: hold ? 'agent_held' : 'agent_available', ownerId: errand.agentId },
        input.amountKobo,
      ),
    ],
  });
  if (posted && hold) {
    await tx.insert(earningHolds).values({
      userId: errand.agentId,
      countryCode: errand.countryCode,
      errandId: errand.id,
      amountKobo: input.amountKobo,
      availableAt: new Date(Date.now() + input.holdHours * HOUR_MS),
    });
  }
  return posted;
}
