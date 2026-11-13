import { Body, Controller, Inject, Param } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { CorrelationId, CurrentTenant } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { CommercialService } from './commercial.service.js';

const {
  listSubscriptions,
  setSubscriptionTerms,
  listPriceBook,
  addPriceBookEntry,
  removePriceBookEntry,
  listRenewals,
  setRenewalDecision,
} = routes;

@Controller()
export class CommercialController {
  constructor(@Inject(CommercialService) private readonly commercial: CommercialService) {}

  @Contract(listRenewals)
  renewals(@CurrentTenant() tenant: TrustedTenantContext) {
    return this.commercial.renewals(tenant);
  }

  @Contract(setRenewalDecision)
  setDecision(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('connectionId', new ZodPipe(setRenewalDecision.params.connectionId))
    connectionId: string,
    @Param('subscriptionId', new ZodPipe(setRenewalDecision.params.subscriptionId))
    subscriptionId: string,
    @Body(new ZodPipe(setRenewalDecision.body)) body: z.output<typeof setRenewalDecision.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.commercial.setRenewalDecision(
      tenant,
      connectionId,
      subscriptionId,
      body,
      correlationId,
    );
  }

  @Contract(listSubscriptions)
  subscriptions(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('connectionId', new ZodPipe(listSubscriptions.params.connectionId)) connectionId: string,
  ) {
    return this.commercial.subscriptions(tenant, connectionId);
  }

  @Contract(setSubscriptionTerms)
  setTerms(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('connectionId', new ZodPipe(setSubscriptionTerms.params.connectionId))
    connectionId: string,
    @Param('subscriptionId', new ZodPipe(setSubscriptionTerms.params.subscriptionId))
    subscriptionId: string,
    @Body(new ZodPipe(setSubscriptionTerms.body)) body: z.output<typeof setSubscriptionTerms.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.commercial.setTerms(tenant, connectionId, subscriptionId, body, correlationId);
  }

  @Contract(listPriceBook)
  priceBook(@CurrentTenant() tenant: TrustedTenantContext) {
    return this.commercial.priceBook(tenant);
  }

  @Contract(addPriceBookEntry)
  addPrice(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Body(new ZodPipe(addPriceBookEntry.body)) body: z.output<typeof addPriceBookEntry.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.commercial.addPrice(tenant, body, correlationId);
  }

  @Contract(removePriceBookEntry)
  async removePrice(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('entryId', new ZodPipe(removePriceBookEntry.params.entryId)) entryId: string,
    @CorrelationId() correlationId: string,
  ): Promise<void> {
    await this.commercial.removePrice(tenant, entryId, correlationId);
  }
}
