import { Global, Inject, Module, OnModuleInit } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../config/app-config';
import { RECURRING_JOBS, type RecurringJobs } from '../timers/recurring-jobs';
import { CardsController, PaymentReturnController } from './cards.controller';
import { CardsService } from './cards.service';
import { DepositsService } from './deposits.service';
import { ErrandPaymentsService } from './errand-payments.service';
import { LedgerService } from './ledger.service';
import { MoneyController } from './money.controller';
import { PaymentsService } from './payments.service';
import { PayoutsService } from './payouts.service';
import { ReconciliationService } from './reconciliation.service';
import { RefundsService } from './refunds.service';
import { WalletService } from './wallet.service';
import { WebhooksController } from './webhooks.controller';
import { WithdrawalHoldsService } from './withdrawal-holds.service';

@Global()
@Module({
  controllers: [MoneyController, WebhooksController, CardsController, PaymentReturnController],
  providers: [
    LedgerService,
    WalletService,
    DepositsService,
    PayoutsService,
    ReconciliationService,
    WithdrawalHoldsService,
    RefundsService,
    PaymentsService,
    CardsService,
    ErrandPaymentsService,
  ],
  exports: [
    LedgerService,
    WalletService,
    DepositsService,
    PayoutsService,
    ReconciliationService,
    WithdrawalHoldsService,
    RefundsService,
    PaymentsService,
    CardsService,
    ErrandPaymentsService,
  ],
})
export class MoneyModule implements OnModuleInit {
  constructor(
    @Inject(RECURRING_JOBS) private readonly jobs: RecurringJobs,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly payouts: PayoutsService,
    private readonly reconciliation: ReconciliationService,
    private readonly payments: PaymentsService,
    private readonly refunds: RefundsService,
  ) {}

  onModuleInit() {
    this.jobs.register('payouts.daily', this.config.PAYOUT_CRON, () => this.payouts.runDaily());
    this.jobs.register('payouts.retry', this.config.PAYOUT_RETRY_CRON, () => this.payouts.retryPending());
    this.jobs.register('reconcile.daily', this.config.RECONCILE_CRON, () => this.reconciliation.run());
    this.jobs.register('payouts.balance', this.config.BALANCE_CHECK_CRON, () => this.reconciliation.checkBalances());
    this.jobs.register('payments.retry', this.config.PAYMENTS_RETRY_CRON, async () => {
      await this.payments.closeUnpaid();
      await this.refunds.run();
    });
  }
}
