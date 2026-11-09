import { Body, Controller, Inject, Logger, Param, Query, Res } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import type { Response } from 'express';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { streamExport } from '../http/csv-response.js';
import { CorrelationId, CurrentTenant } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { InventoryService } from './inventory.service.js';

const {
  requestSync,
  connectionStatus,
  listLicenses,
  listUsers,
  inventorySummary,
  exportLicenses,
  exportUsers,
} = routes;

@Controller()
export class InventoryController {
  private readonly logger = new Logger('Exports');

  constructor(@Inject(InventoryService) private readonly inventory: InventoryService) {}

  @Contract(requestSync)
  sync(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('connectionId', new ZodPipe(requestSync.params.connectionId)) connectionId: string,
    @Body(new ZodPipe(requestSync.body)) _body: unknown,
  ) {
    return this.inventory.requestSync(tenant, connectionId);
  }

  @Contract(connectionStatus)
  status(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('connectionId', new ZodPipe(connectionStatus.params.connectionId)) connectionId: string,
  ) {
    return this.inventory.status(tenant, connectionId);
  }

  @Contract(listLicenses)
  licenses(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('connectionId', new ZodPipe(listLicenses.params.connectionId)) connectionId: string,
  ) {
    return this.inventory.licenses(tenant, connectionId);
  }

  @Contract(listUsers)
  users(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('connectionId', new ZodPipe(listUsers.params.connectionId)) connectionId: string,
    @Query(new ZodPipe(listUsers.query)) query: z.output<typeof listUsers.query>,
  ) {
    return this.inventory.users(tenant, connectionId, query);
  }

  @Contract(inventorySummary)
  summary(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('connectionId', new ZodPipe(inventorySummary.params.connectionId)) connectionId: string,
  ) {
    return this.inventory.summary(tenant, connectionId);
  }

  @Contract(exportLicenses)
  async exportLicenseFile(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('connectionId', new ZodPipe(exportLicenses.params.connectionId)) connectionId: string,
    @CorrelationId() correlationId: string,
    @Res() response: Response,
  ): Promise<void> {
    await streamExport(
      response,
      (sink) => this.inventory.exportLicenses(tenant, connectionId, correlationId, sink),
      (error) => this.exportFailed(error, correlationId),
    );
  }

  @Contract(exportUsers)
  async exportUserFile(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('connectionId', new ZodPipe(exportUsers.params.connectionId)) connectionId: string,
    @Query(new ZodPipe(exportUsers.query)) query: z.output<typeof exportUsers.query>,
    @CorrelationId() correlationId: string,
    @Res() response: Response,
  ): Promise<void> {
    await streamExport(
      response,
      (sink) => this.inventory.exportUsers(tenant, connectionId, query, correlationId, sink),
      (error) => this.exportFailed(error, correlationId),
    );
  }

  private exportFailed(error: unknown, correlationId: string): void {
    // The name only: the message could contain exported data.
    this.logger.error(
      `Export failed part-way error=${error instanceof Error ? error.name : 'Unknown'} correlationId=${correlationId}`,
    );
  }
}
