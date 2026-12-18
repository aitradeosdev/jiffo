import { Global, Inject, Module, OnModuleInit } from '@nestjs/common';
import { RECURRING_JOBS, type RecurringJobs } from '../timers/recurring-jobs';
import { IdentityChecksService } from './identity-checks.service';
import { IdentityProviderController } from './identity.controller';

/** Agents' identity checks, and what identity providers reach. Customers don't check their ID. */
@Global()
@Module({
  controllers: [IdentityProviderController],
  providers: [IdentityChecksService],
  exports: [IdentityChecksService],
})
export class IdentityModule implements OnModuleInit {
  constructor(
    @Inject(RECURRING_JOBS) private readonly jobs: RecurringJobs,
    private readonly checks: IdentityChecksService,
  ) {}

  onModuleInit() {
    // Daily, forget attempts and webhook signatures older than any limit looks at.
    this.jobs.register('identity.prune', '23 3 * * *', () => this.checks.prune());
  }
}
