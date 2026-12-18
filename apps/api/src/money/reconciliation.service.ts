import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, count, desc, eq, inArray, isNotNull, lt, sum, sql } from 'drizzle-orm';
import { DB, type Db } from '../db/database.module';
import { countries, deposits, payouts, reconciliationRuns, refunds } from '../db/schema';
import { PAYMENTS, type PaymentsAdapter } from '../adapters/payments';
import { LedgerService } from './ledger.service';
import { ProvidersService } from '../providers/providers.service';
import { DepositsService } from './deposits.service';
import { AlertsService } from '../alerts/alerts.service';
import { CountriesService } from '../countries/countries.service';
import { formatNaira } from '@jiffo/shared';

const DAY_MS = 86_400_000;

/**
 * The daily check that the ledger's cash matches what the payment provider holds. Payouts and refunds the
 * provider has already taken from its balance, but not yet confirmed, are allowed for. Any difference is saved
 * for finance to look at in admin and raises an alert; nothing is corrected automatically. A shortfall
 * beyond the tolerance in settings pauses instant withdrawals until finance clears it.
 */
@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(PAYMENTS) private readonly payments: PaymentsAdapter,
    private readonly ledger: LedgerService,
    private readonly deposits: DepositsService,
    private readonly providers: ProvidersService,
    private readonly alerts: AlertsService,
    private readonly countries: CountriesService,
  ) {}

  /**
   * What every payments provider still holding Jiffo's money reports, added up: the one in use, and any
   * that top-ups, payments or payouts went through before admin switched. The ledger's cash is one number for all.
   */
  private async balances(countryCode: string, currency: string) {
    const used = await this.db.execute<{ provider: string }>(sql`
      select distinct provider from deposits where country_code = ${countryCode} and status = 'succeeded'
      union select distinct provider from payments where country_code = ${countryCode} and status = 'succeeded'
      union select distinct provider from payouts where country_code = ${countryCode} and provider is not null`);
    const names: string[] = [];
    let providerBalanceKobo = 0;
    for (const name of [...new Set([this.payments.name, ...used.rows.map((r) => r.provider)])].sort()) {
      const adapter = this.providers.named('payments', name);
      // No provider set up at all, or its keys were removed: its balance can't be read, and any money left
      // there shows as a difference.
      if (!adapter || adapter.name === 'none') {
        if (name !== 'none') this.logger.warn(`Reconciliation leaves out ${name}, which is no longer set up`);
        continue;
      }
      providerBalanceKobo += await adapter.balance(currency);
      names.push(name);
    }
    return { providerBalanceKobo, names };
  }

  /**
   * Money the provider has taken from its balance and not yet confirmed as arrived: payouts being processed,
   * and refunds it has accepted but not yet given back. The ledger still counts both as cash until they land.
   */
  async inTransit(countryCode: string) {
    const [[payout], [refund]] = await Promise.all([
      this.db
        .select({ total: sum(payouts.sendKobo) })
        .from(payouts)
        .where(and(eq(payouts.countryCode, countryCode), eq(payouts.status, 'processing'))),
      this.db
        .select({ total: sum(refunds.amountKobo) })
        .from(refunds)
        .where(and(eq(refunds.countryCode, countryCode), eq(refunds.status, 'pending'))),
    ]);
    return { payoutsKobo: Number(payout?.total ?? 0), refundsKobo: Number(refund?.total ?? 0) };
  }

  async run() {
    await this.deposits.syncExpired();
    const live = await this.db.select().from(countries).where(eq(countries.enabled, true));
    const results = [];
    for (const country of live) {
      const [{ providerBalanceKobo, names }, ledgerCashKobo, transit, [pending], [stuck]] = await Promise.all([
        this.balances(country.code, country.currency),
        this.ledger.balance(this.db, { type: 'provider_cash' }, country.code),
        this.inTransit(country.code),
        this.db
          .select({ n: count() })
          .from(deposits)
          .where(
            and(
              eq(deposits.countryCode, country.code),
              eq(deposits.status, 'pending'),
              lt(deposits.expiresAt, new Date()),
            ),
          ),
        this.db
          .select({ n: count() })
          .from(payouts)
          .where(
            and(
              eq(payouts.countryCode, country.code),
              inArray(payouts.status, ['requested', 'processing']),
              lt(payouts.createdAt, new Date(Date.now() - DAY_MS)),
            ),
          ),
      ]);
      const inTransitKobo = transit.payoutsKobo + transit.refundsKobo;
      const differenceKobo = providerBalanceKobo - (ledgerCashKobo - inTransitKobo);
      const { settings } = await this.countries.currentSettings(country.code);
      const tolerance = settings.security.reconciliationToleranceKobo;
      // What finance accepted at the latest cleared check: a gap explained then isn't counted again.
      const [accepted] = await this.db
        .select({ differenceKobo: reconciliationRuns.differenceKobo })
        .from(reconciliationRuns)
        .where(and(eq(reconciliationRuns.countryCode, country.code), isNotNull(reconciliationRuns.clearedAt)))
        .orderBy(desc(reconciliationRuns.createdAt))
        .limit(1);
      const baselineKobo = accepted?.differenceKobo ?? 0;
      const changeKobo = differenceKobo - baselineKobo;
      // Less at the provider than the ledger says Jiffo holds: money may be missing, so instant withdrawals wait.
      const pausesInstant = changeKobo < -tolerance;
      const [run] = await this.db
        .insert(reconciliationRuns)
        .values({
          countryCode: country.code,
          provider: names.join('+'),
          providerBalanceKobo,
          ledgerCashKobo,
          inTransitKobo,
          differenceKobo,
          pendingDeposits: Number(pending?.n ?? 0),
          stuckPayouts: Number(stuck?.n ?? 0),
          baselineKobo,
          pausesInstant,
        })
        .returning();
      if (Math.abs(changeKobo) > tolerance) {
        const since = accepted ? ' since the last cleared check' : '';
        await this.alerts.raise({
          countryCode: country.code,
          kind: 'reconciliation_gap',
          dedupeKey: run!.id,
          message: pausesInstant
            ? `The provider holds ${formatNaira(-changeKobo)} less than the ledger${since}. Instant withdrawals are paused until finance clears the check.`
            : `The provider holds ${formatNaira(changeKobo)} more than the ledger${since}.`,
          data: { runId: run!.id, differenceKobo, baselineKobo },
        });
      }
      // Revenue is money Jiffo has earned: below zero means more went out of it than came in.
      const revenueKobo = await this.ledger.balance(this.db, { type: 'platform_revenue' }, country.code);
      if (revenueKobo < 0) {
        await this.alerts.raise({
          countryCode: country.code,
          kind: 'revenue_negative',
          message: `Platform revenue is -${formatNaira(-revenueKobo)}: more has been paid out of it (adjustments, refunds) than it has earned.`,
          data: { revenueKobo },
        });
      } else {
        await this.alerts.settle(country.code, 'revenue_negative', '', 'Revenue is back above zero');
      }
      results.push(run!);
    }
    return results;
  }

  /** Every few minutes: the money held at the providers, against the low-balance alert in settings. */
  async checkBalances() {
    const live = await this.db.select().from(countries).where(eq(countries.enabled, true));
    for (const country of live) {
      const { settings } = await this.countries.currentSettings(country.code);
      const floor = settings.security.lowProviderBalanceKobo;
      try {
        const { providerBalanceKobo } = await this.balances(country.code, country.currency);
        if (floor > 0 && providerBalanceKobo < floor) {
          await this.alerts.raise({
            countryCode: country.code,
            kind: 'low_provider_balance',
            message: `The payments provider holds ${formatNaira(providerBalanceKobo)}, below the ${formatNaira(floor)} alert level. Withdrawals may be refused until it is topped up.`,
            data: { providerBalanceKobo, floorKobo: floor },
          });
        } else {
          await this.alerts.settle(
            country.code,
            'low_provider_balance',
            '',
            'The balance is back above the alert level',
          );
        }
      } catch (error) {
        this.logger.warn(`Could not check the provider balance in ${country.code}: ${(error as Error).message}`);
      }
    }
  }
}
