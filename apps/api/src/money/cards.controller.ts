import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { Apps, AuthGuard, CurrentAuth } from '../auth/auth.guard';
import type { AuthContext } from '../auth/auth.types';
import { notFound } from '../common/errors';
import { RateLimit } from '../common/rate-limit';
import { PAGE_CSP } from '../common/security-headers';
import { ZodBody } from '../common/zod-body';
import { CardsService } from './cards.service';
import { PaymentsService } from './payments.service';

const CardCheckBody = z.object({
  /** Where in the app the checkout sends the customer back to: the app's own link, from an allow-list. */
  returnTo: z.string().min(1).max(500),
  /** The app's key for this request: a repeated tap opens one checkout. */
  requestId: z.string().uuid().optional(),
});
const ConfirmBody = z.object({ reference: z.string().min(1).max(100) });
const CardId = new ParseUUIDPipe({ exceptionFactory: () => notFound('card_not_found', 'Card not found') });

/** Customer app: the cards in Account, Payment methods. */
@Controller('payment-methods')
@UseGuards(AuthGuard)
@Apps('customer')
export class CardsController {
  constructor(private readonly cards: CardsService) {}

  @Get()
  list(@CurrentAuth() auth: AuthContext) {
    return this.cards.list(auth);
  }

  /** The banks a customer can pay from by USSD, by the code to pay with. */
  @Get('ussd-banks')
  ussdBanks() {
    return this.cards.ussdBanks();
  }

  /** Opens the provider's checkout for a ₦50 payment that saves the card and is given straight back. */
  @Post('cards')
  @RateLimit('paid')
  start(@CurrentAuth() auth: AuthContext, @Body(new ZodBody(CardCheckBody)) body: z.infer<typeof CardCheckBody>) {
    return this.cards.startCheck(auth, body.returnTo, body.requestId);
  }

  /** The app back from the checkout: whether the card was saved. */
  @Post('cards/confirm')
  @HttpCode(200)
  @RateLimit('paid')
  confirm(@CurrentAuth() auth: AuthContext, @Body(new ZodBody(ConfirmBody)) body: z.infer<typeof ConfirmBody>) {
    return this.cards.confirm(auth, body.reference);
  }

  @Delete('cards/:id')
  remove(@CurrentAuth() auth: AuthContext, @Param('id', CardId) id: string) {
    return this.cards.remove(auth, id);
  }

  @Post('cards/:id/default')
  @HttpCode(200)
  makeDefault(@CurrentAuth() auth: AuthContext, @Param('id', CardId) id: string) {
    return this.cards.makeDefault(auth, id);
  }
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The payment's reference as each provider names it on the way back: Paystack's reference, Flutterwave's tx_ref. */
const ReturnQuery = z.object({
  reference: z.string().max(100).optional().catch(undefined),
  trxref: z.string().max(100).optional().catch(undefined),
  tx_ref: z.string().max(100).optional().catch(undefined),
});

/**
 * Where the provider's checkout sends the customer when they are done: back into the app, at the address the
 * app gave when it opened the checkout. The page jumps there by itself and has a link to tap, for a browser
 * that won't open an app without one. The app then asks the API how the payment went: this page says nothing.
 */
@Controller('payments')
export class PaymentReturnController {
  constructor(private readonly payments: PaymentsService) {}

  @Get('return')
  async back(@Query() query: Record<string, unknown>, @Res() res: Response) {
    const given = ReturnQuery.parse(query);
    const reference = given.reference || given.trxref || given.tx_ref;
    const target = reference ? await this.payments.returnTarget(reference) : null;
    const to = target ? escapeHtml(target) : null;
    const body = to
      ? `<p>Taking you back to Jiffo…</p><p><a href="${to}">Back to Jiffo</a></p>`
      : '<p>You can close this page and go back to Jiffo.</p>';
    res
      .type('html')
      .set('cache-control', 'no-store')
      .set('content-security-policy', PAGE_CSP)
      .send(
        `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${to ? `<meta http-equiv="refresh" content="0;url=${to}">` : ''}<title>Jiffo</title></head><body style="font-family:system-ui,sans-serif;padding:24px">${body}</body></html>`,
      );
  }
}
