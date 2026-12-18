import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { Apps, AuthGuard, CurrentAuth } from '../auth/auth.guard';
import { Signed } from '../auth/signed.guard';
import type { AuthContext } from '../auth/auth.types';
import { ZodBody } from '../common/zod-body';
import { RateLimit } from '../common/rate-limit';
import { ErrandId } from '../common/params';
import { PushService } from '../push/push.service';
import { PayWithBody } from '../errands/errand-input';
import { formatNaira } from '@jiffo/shared';
import { PayoutsService } from './payouts.service';
import { WalletService } from './wallet.service';

const Kobo = z.number().int().positive().max(100_000_000_000);
const WithdrawalBody = z.object({
  amountKobo: Kobo,
  speed: z.enum(['instant', 'scheduled']),
  /** The app's key for this request: a repeat with it makes no second withdrawal. */
  requestId: z.string().uuid(),
});
const PayoutAccountBody = z.object({
  bankCode: z.string().min(2).max(10),
  accountNumber: z.string().regex(/^\d{10}$/, 'Account numbers are 10 digits'),
});
const TipBody = z.object({
  amountKobo: Kobo.max(10_000_000),
  /** How to pay it: needed for an errand paid from the bank (payment_needed), else the way the errand was paid. */
  pay: PayWithBody.optional(),
});
const Page = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

@Controller()
@UseGuards(AuthGuard)
export class MoneyController {
  constructor(
    private readonly wallet: WalletService,
    private readonly payouts: PayoutsService,
    private readonly push: PushService,
  ) {}

  /** Available and held earnings, and when held money frees up. Customers keep no money with Jiffo. */
  @Get('wallet')
  @Apps('agent')
  summary(@CurrentAuth() auth: AuthContext) {
    return this.wallet.summary(auth);
  }

  @Get('wallet/transactions')
  @Apps('agent')
  history(@CurrentAuth() auth: AuthContext, @Query(new ZodBody(Page)) q: z.infer<typeof Page>) {
    return this.wallet.history(auth, q.before, q.limit);
  }

  // Signed by the agent's phone, with their app PIN (docs/security-plan.md, A3, A5, A7).
  @Signed({ attest: 'withdrawal' })
  @Post('wallet/withdrawals')
  @Apps('agent')
  withdraw(@CurrentAuth() auth: AuthContext, @Body(new ZodBody(WithdrawalBody)) body: z.infer<typeof WithdrawalBody>) {
    return this.payouts.request(auth, body.amountKobo, body.speed, body.requestId);
  }

  @Get('wallet/withdrawals')
  @Apps('agent')
  listWithdrawals(@CurrentAuth() auth: AuthContext) {
    return this.payouts.list(auth, 30);
  }

  /** Agents choose their payout bank. */
  @Get('banks')
  banks() {
    return this.payouts.listBanks();
  }

  @Get('payout-account')
  @Apps('agent')
  getPayoutAccount(@CurrentAuth() auth: AuthContext) {
    return this.payouts.getAccount(auth);
  }

  @Signed({ selfie: 'payout_change', attest: 'payout_account' })
  @Put('payout-account')
  @Apps('agent')
  setPayoutAccount(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodBody(PayoutAccountBody)) body: z.infer<typeof PayoutAccountBody>,
  ) {
    return this.payouts.setAccount(auth, body.bankCode, body.accountNumber);
  }

  /** Each can cost a call to the payments provider: a card charge, or an account number to transfer to. */
  @Post('errands/:id/tip')
  @RateLimit('paid')
  @Apps('customer')
  @HttpCode(201)
  async tip(
    @CurrentAuth() auth: AuthContext,
    @Param('id', ErrandId) id: string,
    @Body(new ZodBody(TipBody)) body: z.infer<typeof TipBody>,
  ) {
    const { agentId, amountKobo, told } = await this.wallet.tip(auth, id, body.amountKobo, body.pay);
    // A tip paid by card or from the bank is told as its payment is recorded.
    if (!told) {
      await this.push.notifyUser(agentId, 'agent', {
        title: 'You got a tip',
        body: `${formatNaira(amountKobo)} from your customer.`,
        data: { type: 'wallet.tip', errandId: id },
      });
    }
    return { amountKobo };
  }
}
