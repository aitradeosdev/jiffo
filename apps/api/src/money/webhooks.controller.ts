import { RateLimit } from '../common/rate-limit';
import { Controller, HttpCode, Inject, Logger, Param, Post, Req } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request } from 'express';
import { and, eq } from 'drizzle-orm';
import { DB, type Db } from '../db/database.module';
import { providerEvents } from '../db/schema';
import { badRequest, forbidden, notFound, unauthorized } from '../common/errors';
import { redact } from '../common/redact';
import { ProvidersService } from '../providers/providers.service';
import { PaymentsProviderError, type PaymentsAdapter } from '../adapters/payments';
import { DepositsService } from './deposits.service';
import { AlertsService } from '../alerts/alerts.service';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { PayoutsService } from './payouts.service';
import { PaymentsService } from './payments.service';
import { RefundsService } from './refunds.service';

/**
 * Payment provider webhooks. The signature is checked on the raw body, every event is stored, a repeat
 * delivery is acknowledged without being applied twice, and the status is always re-read from the
 * provider before money moves.
 */
@Controller('webhooks')
@RateLimit('webhook')
export class WebhooksController {
  private readonly logger = new Logger(WebhooksController.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly providers: ProvidersService,
    private readonly deposits: DepositsService,
    private readonly payouts: PayoutsService,
    private readonly customerPayments: PaymentsService,
    private readonly refunds: RefundsService,
    private readonly alerts: AlertsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * With PAYSTACK_WEBHOOK_IPS set, Paystack's calls are taken only from the addresses Paystack sends from
   * (docs/security-plan.md, P4), on top of the signature. Needs TRUST_PROXY_HOPS right, so the address seen is
   * Paystack's and not the load balancer's.
   */
  private fromProvider(provider: string, req: Request) {
    if (provider !== 'paystack' || !this.config.PAYSTACK_WEBHOOK_IPS) return;
    const allowed = this.config.PAYSTACK_WEBHOOK_IPS.split(',').map((ip) => ip.trim());
    if (!allowed.includes(req.ip ?? '')) {
      this.logger.warn(`Paystack call from ${req.ip ?? 'an unknown address'}, which isn't on the allow-list; refused`);
      throw forbidden('not_allowed', 'Not allowed');
    }
  }

  /**
   * Paystack's transfer approval URL: asked before every transfer, it answers 200 only for a withdrawal
   * Jiffo is sending, for its amount and recipient (PayoutsService.approve), and 400 otherwise. The owner
   * registers this address in the Paystack dashboard.
   */
  @Post(':provider/transfer-approval')
  @HttpCode(200)
  async approveTransfer(@Param('provider') provider: string, @Req() req: RawBodyRequest<Request>) {
    this.fromProvider(provider, req);
    const payments = this.providers.named('payments', provider);
    if (!payments?.parseTransferApproval) throw notFound('not_found', 'Not found');
    if (!req.rawBody) throw badRequest('invalid_request', 'Missing body');
    const ask = payments.parseTransferApproval(req.rawBody, req.headers);
    if (!ask) throw unauthorized('invalid_signature', 'Signature does not match');
    const decision = await this.payouts.approve(provider, ask);
    if (!decision.approved) throw badRequest('transfer_not_approved', 'Transfer not approved');
    return { approved: true };
  }

  /**
   * One address per payments provider (/webhooks/paystack and so on). A provider that admin switched away
   * from still delivers here for what it started, as long as its keys are kept.
   */
  @Post(':provider')
  @HttpCode(200)
  async receive(@Param('provider') provider: string, @Req() req: RawBodyRequest<Request>) {
    this.fromProvider(provider, req);
    const payments = this.providers.named('payments', provider);
    if (!payments) throw notFound('not_found', 'Not found');
    if (!req.rawBody) throw badRequest('invalid_request', 'Missing body');
    const event = payments.parseWebhook(req.rawBody, req.headers);
    if (!event) throw unauthorized('invalid_signature', 'Signature does not match');

    const kind = event.kind === 'ignored' ? event.event : event.kind;
    await this.db
      .insert(providerEvents)
      .values({ provider, eventKey: event.eventKey, kind, payload: redact(event.raw) })
      .onConflictDoNothing();
    const [stored] = await this.db
      .select()
      .from(providerEvents)
      .where(and(eq(providerEvents.provider, provider), eq(providerEvents.eventKey, event.eventKey)));
    if (stored?.processedAt) return { received: true, duplicate: true };

    try {
      if (event.kind === 'charge') await this.charged(provider, payments, event);
      if (event.kind === 'refund') await this.refunds.syncPayment(event.reference);
      if (event.kind === 'transfer') await this.payouts.sync(event.reference);
    } catch (error) {
      const message = (error as Error).message;
      await this.db.update(providerEvents).set({ error: message }).where(eq(providerEvents.id, stored!.id));
      this.logger.error(`Webhook ${event.eventKey} failed: ${message}`);
      // A non-200 answer makes the provider deliver it again later.
      throw error;
    }
    await this.db
      .update(providerEvents)
      .set({ processedAt: new Date(), error: null })
      .where(eq(providerEvents.id, stored!.id));
    return { received: true };
  }

  /**
   * News of a payment: one made on a checkout (a card check), else a top-up of before. Told it was paid but the
   * provider's API doesn't show it yet, this throws, so the provider delivers the webhook again later instead
   * of it being kept as handled.
   */
  private async charged(provider: string, payments: PaymentsAdapter, event: { reference: string; eventKey: string }) {
    const payment = await this.customerPayments.sync(event.reference);
    if (payment) {
      if (payment.payment.status !== 'succeeded' && payment.seen === 'pending') {
        throw new Error(`Payment ${event.reference} not visible as paid yet`);
      }
      return;
    }
    const deposit = await this.deposits.sync(event.reference);
    if (!deposit) await this.unknownDeposit(provider, payments, event);
    if (deposit?.status === 'pending') throw new Error(`Deposit ${event.reference} not visible as paid yet`);
  }

  /**
   * A payment under a reference no top-up here has, such as a transfer into an own account number given out
   * before those were withdrawn: money with no customer. Once the provider confirms it was paid, finance is
   * alerted to find whose it is; nothing is credited. While it can't be confirmed either way (the provider
   * can't be asked, or doesn't show it paid yet), this throws, so the webhook is delivered again rather than
   * kept as handled with nobody told. A reference the provider has no record of is nothing to look at.
   */
  private async unknownDeposit(
    provider: string,
    payments: PaymentsAdapter,
    event: { reference: string; eventKey: string },
  ) {
    const paid = await payments.verifyPayment(event.reference).catch((error: unknown) => {
      if (error instanceof PaymentsProviderError && (error.status === 404 || /not found/i.test(error.message))) {
        return null;
      }
      throw error;
    });
    if (paid?.status === 'pending') throw new Error(`Payment ${event.reference} not visible as paid yet`);
    if (paid?.status !== 'success') return;
    await this.alerts.raise({
      countryCode: this.config.DEFAULT_COUNTRY,
      kind: 'deposit_unknown',
      dedupeKey: event.reference,
      message: `${provider} reported a payment for ${event.reference}, which matches no top-up. Find whose money it is before crediting anyone.`,
      data: { provider, reference: event.reference, eventKey: event.eventKey },
    });
  }
}
