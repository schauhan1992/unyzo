import { Body, Controller, Inject, Param, Query } from '@nestjs/common';
import type { Permission } from '@unyzo/authorization';
import { routes } from '@unyzo/contracts';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { CorrelationId, CurrentPermissions, CurrentTenant } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { OffboardingService } from './offboarding.service.js';

const {
  findLeavers,
  listOffboarding,
  getOffboarding,
  requestOffboarding,
  approveOffboarding,
  rejectOffboarding,
  cancelOffboarding,
  cutOffAccess,
  confirmOffboardingStep,
  requestLeaverLicenses,
} = routes;

const requestIdPipe = new ZodPipe(getOffboarding.params.requestId);

/** Offboarding (ADR-029). Only cutting off access writes to Microsoft 365. */
@Controller()
export class OffboardingController {
  constructor(@Inject(OffboardingService) private readonly offboarding: OffboardingService) {}

  @Contract(findLeavers)
  people(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Query(new ZodPipe(findLeavers.query)) query: z.output<typeof findLeavers.query>,
  ) {
    return this.offboarding.findPeople(tenant, query.connectionId, query.q);
  }

  @Contract(listOffboarding)
  list(@CurrentTenant() tenant: TrustedTenantContext) {
    return this.offboarding.list(tenant);
  }

  @Contract(getOffboarding)
  get(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
  ) {
    return this.offboarding.get(tenant, requestId);
  }

  @Contract(requestOffboarding)
  request(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Body(new ZodPipe(requestOffboarding.body)) body: z.output<typeof requestOffboarding.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.offboarding.request(tenant, body, correlationId);
  }

  @Contract(approveOffboarding)
  approve(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.offboarding.approve(tenant, requestId, correlationId);
  }

  @Contract(rejectOffboarding)
  reject(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
    @Body(new ZodPipe(rejectOffboarding.body)) body: z.output<typeof rejectOffboarding.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.offboarding.reject(tenant, requestId, body.note, correlationId);
  }

  @Contract(cancelOffboarding)
  cancel(
    @CurrentTenant() tenant: TrustedTenantContext,
    @CurrentPermissions() permissions: ReadonlySet<Permission>,
    @Param('requestId', requestIdPipe) requestId: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.offboarding.cancel(tenant, permissions, requestId, correlationId);
  }

  @Contract(cutOffAccess)
  cutOff(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.offboarding.cutOff(tenant, requestId, correlationId);
  }

  @Contract(confirmOffboardingStep)
  confirm(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
    @Body(new ZodPipe(confirmOffboardingStep.body))
    body: z.output<typeof confirmOffboardingStep.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.offboarding.confirm(tenant, requestId, body, correlationId);
  }

  @Contract(requestLeaverLicenses)
  licenses(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.offboarding.requestLicenses(tenant, requestId, correlationId);
  }
}
