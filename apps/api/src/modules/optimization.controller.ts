import { Body, Controller, Inject, Param, Query } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { CorrelationId, CurrentTenant } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { OptimizationService } from './optimization.service.js';

const {
  startOptimizationRun,
  listOptimizationRuns,
  getOptimizationRun,
  listRecommendations,
  getOptimizationPolicy,
  setOptimizationPolicy,
} = routes;

@Controller()
export class OptimizationController {
  constructor(@Inject(OptimizationService) private readonly optimization: OptimizationService) {}

  @Contract(startOptimizationRun)
  start(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Body(new ZodPipe(startOptimizationRun.body)) body: z.output<typeof startOptimizationRun.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.optimization.run(tenant, body.connectionId, correlationId);
  }

  @Contract(listOptimizationRuns)
  list(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Query(new ZodPipe(listOptimizationRuns.query))
    query: z.output<typeof listOptimizationRuns.query>,
  ) {
    return this.optimization.list(tenant, query.connectionId);
  }

  @Contract(getOptimizationRun)
  get(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('runId', new ZodPipe(getOptimizationRun.params.runId)) runId: string,
  ) {
    return this.optimization.get(tenant, runId);
  }

  @Contract(listRecommendations)
  recommendations(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('runId', new ZodPipe(listRecommendations.params.runId)) runId: string,
    @Query(new ZodPipe(listRecommendations.query))
    query: z.output<typeof listRecommendations.query>,
  ) {
    return this.optimization.recommendations(tenant, runId, query);
  }

  @Contract(getOptimizationPolicy)
  policy(@CurrentTenant() tenant: TrustedTenantContext) {
    return this.optimization.policy(tenant);
  }

  @Contract(setOptimizationPolicy)
  setPolicy(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Body(new ZodPipe(setOptimizationPolicy.body))
    body: z.output<typeof setOptimizationPolicy.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.optimization.setPolicy(tenant, body, correlationId);
  }
}
