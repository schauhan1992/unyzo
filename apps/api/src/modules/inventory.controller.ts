import { Body, Controller, Inject, Param, Query } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { CurrentTenant } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { InventoryService } from './inventory.service.js';

const { requestSync, connectionStatus, listLicenses, listUsers, inventorySummary } = routes;

@Controller()
export class InventoryController {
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
}
