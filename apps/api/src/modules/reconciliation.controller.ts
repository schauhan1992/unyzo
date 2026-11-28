import { Body, Controller, Inject } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { CorrelationId, CurrentTenant } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { ReconciliationService } from './reconciliation.service.js';

const { getReconciliation, markReconciliation } = routes;

/** Subscription reconciliation (ADR-028). Read only towards Microsoft. */
@Controller()
export class ReconciliationController {
  constructor(
    @Inject(ReconciliationService) private readonly reconciliation: ReconciliationService,
  ) {}

  @Contract(getReconciliation)
  list(@CurrentTenant() tenant: TrustedTenantContext) {
    return this.reconciliation.list(tenant);
  }

  @Contract(markReconciliation)
  mark(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Body(new ZodPipe(markReconciliation.body)) body: z.output<typeof markReconciliation.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.reconciliation.mark(tenant, body, correlationId);
  }
}
