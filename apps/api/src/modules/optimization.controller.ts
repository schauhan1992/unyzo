import { Body, Controller, Inject, Logger, Param, Query, Res } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import type { Response } from 'express';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { streamExport } from '../http/csv-response.js';
import { CorrelationId, CurrentTenant } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { OptimizationService, type ReviewAction } from './optimization.service.js';

const {
  startOptimizationRun,
  listOptimizationRuns,
  getOptimizationRun,
  listRecommendations,
  getOptimizationPolicy,
  setOptimizationPolicy,
  reviewRecommendation,
  approveRecommendation,
  rejectRecommendation,
  reopenRecommendation,
  markRecommendationApplied,
  signOffOptimizationRun,
  exportRecommendations,
} = routes;

type ReviewBody = z.output<typeof reviewRecommendation.body>;
const reviewBody = new ZodPipe(reviewRecommendation.body);
const recommendationId = new ZodPipe(reviewRecommendation.params.recommendationId);

@Controller()
export class OptimizationController {
  private readonly logger = new Logger('Exports');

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

  @Contract(signOffOptimizationRun)
  signOff(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('runId', new ZodPipe(signOffOptimizationRun.params.runId)) runId: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.optimization.signOff(tenant, runId, correlationId);
  }

  @Contract(exportRecommendations)
  async exportFile(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('runId', new ZodPipe(exportRecommendations.params.runId)) runId: string,
    @CorrelationId() correlationId: string,
    @Res() response: Response,
  ): Promise<void> {
    await streamExport(
      response,
      (sink) => this.optimization.exportRecommendations(tenant, runId, correlationId, sink),
      // The name only: the message could contain exported data.
      (error) =>
        this.logger.error(
          `Export failed part-way error=${error instanceof Error ? error.name : 'Unknown'} correlationId=${correlationId}`,
        ),
    );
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

  @Contract(reviewRecommendation)
  review(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('recommendationId', recommendationId) id: string,
    @Body(reviewBody) body: ReviewBody,
    @CorrelationId() correlationId: string,
  ) {
    return this.step(tenant, id, 'review', body, correlationId);
  }

  @Contract(approveRecommendation)
  approve(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('recommendationId', recommendationId) id: string,
    @Body(reviewBody) body: ReviewBody,
    @CorrelationId() correlationId: string,
  ) {
    return this.step(tenant, id, 'approve', body, correlationId);
  }

  @Contract(rejectRecommendation)
  reject(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('recommendationId', recommendationId) id: string,
    @Body(reviewBody) body: ReviewBody,
    @CorrelationId() correlationId: string,
  ) {
    return this.step(tenant, id, 'reject', body, correlationId);
  }

  @Contract(reopenRecommendation)
  reopen(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('recommendationId', recommendationId) id: string,
    @Body(reviewBody) body: ReviewBody,
    @CorrelationId() correlationId: string,
  ) {
    return this.step(tenant, id, 'reopen', body, correlationId);
  }

  @Contract(markRecommendationApplied)
  markApplied(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('recommendationId', recommendationId) id: string,
    @Body(reviewBody) body: ReviewBody,
    @CorrelationId() correlationId: string,
  ) {
    return this.step(tenant, id, 'mark-applied', body, correlationId);
  }

  private step(
    tenant: TrustedTenantContext,
    id: string,
    action: ReviewAction,
    body: ReviewBody,
    correlationId: string,
  ) {
    return this.optimization.transition(tenant, id, action, body, correlationId);
  }
}
