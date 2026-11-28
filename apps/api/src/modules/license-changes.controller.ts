import { Body, Controller, Inject, Param } from '@nestjs/common';
import type { Permission } from '@unyzo/authorization';
import { routes } from '@unyzo/contracts';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import {
  CorrelationId,
  CurrentActor,
  CurrentPermissions,
  CurrentTenant,
  type Actor,
} from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { LicenseChangesService } from './license-changes.service.js';

const {
  startWriteConsent,
  completeWriteConsent,
  listLicenseChanges,
  getLicenseChange,
  createLicenseChange,
  dryRunLicenseChange,
  approveLicenseChange,
  rejectLicenseChange,
  cancelLicenseChange,
  runLicenseChange,
  retryLicenseChange,
  closeLicenseChange,
} = routes;

const requestIdPipe = new ZodPipe(getLicenseChange.params.requestId);

/** License change requests and write access (ADR-026), and running them (ADR-027). */
@Controller()
export class LicenseChangesController {
  constructor(@Inject(LicenseChangesService) private readonly changes: LicenseChangesService) {}

  @Contract(startWriteConsent)
  startWrite(
    @CurrentTenant() tenant: TrustedTenantContext,
    @CurrentActor() actor: Actor,
    @Param('connectionId', new ZodPipe(startWriteConsent.params.connectionId)) connectionId: string,
  ) {
    return this.changes.startWriteConsent(tenant, actor, connectionId);
  }

  @Contract(completeWriteConsent)
  completeWrite(
    @CurrentTenant() tenant: TrustedTenantContext,
    @CurrentActor() actor: Actor,
    @Param('connectionId', new ZodPipe(completeWriteConsent.params.connectionId))
    connectionId: string,
    @Body(new ZodPipe(completeWriteConsent.body))
    body: z.output<typeof completeWriteConsent.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.changes.completeWriteConsent(tenant, actor, connectionId, body, correlationId);
  }

  @Contract(listLicenseChanges)
  list(@CurrentTenant() tenant: TrustedTenantContext) {
    return this.changes.list(tenant);
  }

  @Contract(getLicenseChange)
  get(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
  ) {
    return this.changes.get(tenant, requestId);
  }

  @Contract(createLicenseChange)
  create(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Body(new ZodPipe(createLicenseChange.body)) body: z.output<typeof createLicenseChange.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.changes.create(tenant, body, correlationId);
  }

  @Contract(dryRunLicenseChange)
  dryRun(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.changes.dryRun(tenant, requestId, correlationId);
  }

  @Contract(approveLicenseChange)
  approve(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.changes.approve(tenant, requestId, correlationId);
  }

  @Contract(rejectLicenseChange)
  reject(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
    @Body(new ZodPipe(rejectLicenseChange.body)) body: z.output<typeof rejectLicenseChange.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.changes.reject(tenant, requestId, body.note, correlationId);
  }

  @Contract(cancelLicenseChange)
  cancel(
    @CurrentTenant() tenant: TrustedTenantContext,
    @CurrentPermissions() permissions: ReadonlySet<Permission>,
    @Param('requestId', requestIdPipe) requestId: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.changes.cancel(tenant, permissions, requestId, correlationId);
  }

  @Contract(runLicenseChange)
  run(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.changes.run(tenant, requestId, correlationId);
  }

  @Contract(retryLicenseChange)
  retry(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.changes.retry(tenant, requestId, correlationId);
  }

  @Contract(closeLicenseChange)
  close(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('requestId', requestIdPipe) requestId: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.changes.closeFinished(tenant, requestId, correlationId);
  }
}
