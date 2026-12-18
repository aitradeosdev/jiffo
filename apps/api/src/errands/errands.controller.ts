import { RateLimit } from '../common/rate-limit';
import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import type { z } from 'zod';
import { Apps, AuthGuard, CurrentAuth } from '../auth/auth.guard';
import type { AuthContext } from '../auth/auth.types';
import { ZodBody } from '../common/zod-body';
import { ErrandId } from '../common/params';
import {
  BoardQuery,
  ConfirmPaymentBody,
  CreateErrandBody,
  ErrandEventBody,
  ListQuery,
  PayErrandBody,
  QuoteBody,
  UseCardBody,
} from './errand-input';
import { ErrandsService } from './errands.service';

@Controller('errands')
@UseGuards(AuthGuard)
export class ErrandsController {
  constructor(private readonly errands: ErrandsService) {}

  @Post()
  @Apps('customer')
  create(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodBody(CreateErrandBody)) body: z.infer<typeof CreateErrandBody>,
  ) {
    return this.errands.create(auth, body);
  }

  /** The suggested fee for a route, with the distance and time it is based on. */
  @Post('quote')
  @RateLimit('paid')
  @Apps('customer')
  @HttpCode(200)
  quote(@CurrentAuth() auth: AuthContext, @Body(new ZodBody(QuoteBody)) body: z.infer<typeof QuoteBody>) {
    return this.errands.quote(auth, body.stops);
  }

  @Get()
  list(@CurrentAuth() auth: AuthContext, @Query(new ZodBody(ListQuery)) q: z.infer<typeof ListQuery>) {
    return this.errands.listMine(auth, q.before, q.limit);
  }

  @Get('board')
  @RateLimit('board')
  @Apps('agent')
  board(@CurrentAuth() auth: AuthContext, @Query(new ZodBody(BoardQuery)) q: z.infer<typeof BoardQuery>) {
    return this.errands.board(auth, q);
  }

  @Get(':id')
  get(@CurrentAuth() auth: AuthContext, @Param('id', ErrandId) id: string) {
    return this.errands.get(id, auth);
  }

  @Get(':id/events')
  events(@CurrentAuth() auth: AuthContext, @Param('id', ErrandId) id: string) {
    return this.errands.events(id, auth);
  }

  @Get(':id/pin')
  @Apps('customer')
  pin(@CurrentAuth() auth: AuthContext, @Param('id', ErrandId) id: string) {
    return this.errands.pin(id, auth);
  }

  /**
   * Pays for an errand waiting for its payment, sent to be paid from the bank or its card turned down as an agent
   * accepted: by card, charged at once, or from the bank, shown in the errand until the money is in. Out to agents
   * once paid.
   */
  @Post(':id/pay')
  @RateLimit('paid')
  @Apps('customer')
  @HttpCode(200)
  pay(
    @CurrentAuth() auth: AuthContext,
    @Param('id', ErrandId) id: string,
    @Body(new ZodBody(PayErrandBody)) body: z.infer<typeof PayErrandBody>,
  ) {
    return this.errands.pay(id, auth, body);
  }

  /** Another of the customer's cards for the errand from now on, such as after theirs was declined. */
  @Put(':id/card')
  @RateLimit('paid')
  @Apps('customer')
  useCard(
    @CurrentAuth() auth: AuthContext,
    @Param('id', ErrandId) id: string,
    @Body(new ZodBody(UseCardBody)) body: z.infer<typeof UseCardBody>,
  ) {
    return this.errands.useCard(id, auth, body.cardId);
  }

  /** The customer back from their bank's page for a card payment it asked them to confirm: paid, pending or failed. */
  @Post(':id/payments/confirm')
  @RateLimit('paid')
  @Apps('customer')
  @HttpCode(200)
  confirmPayment(
    @CurrentAuth() auth: AuthContext,
    @Param('id', ErrandId) id: string,
    @Body(new ZodBody(ConfirmPaymentBody)) body: z.infer<typeof ConfirmPaymentBody>,
  ) {
    return this.errands.confirmPayment(id, auth, body.reference);
  }

  @Post(':id/events')
  @HttpCode(200)
  transition(
    @CurrentAuth() auth: AuthContext,
    @Param('id', ErrandId) id: string,
    @Body(new ZodBody(ErrandEventBody)) body: z.infer<typeof ErrandEventBody>,
  ) {
    return this.errands.transition(id, auth, body);
  }
}
