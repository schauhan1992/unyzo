import { Body, Controller, Inject, Param } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { CorrelationId, CurrentActor, CurrentTenant, type Actor } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { ConnectionsService } from './connections.service.js';

const { completeMicrosoftConsent, disconnectConnection } = routes;

@Controller()
export class ConnectionsController {
  constructor(@Inject(ConnectionsService) private readonly connections: ConnectionsService) {}

  @Contract(routes.listConnections)
  async list(@CurrentTenant() tenant: TrustedTenantContext) {
    return { data: await this.connections.list(tenant) };
  }

  @Contract(routes.startMicrosoftConsent)
  start(@CurrentTenant() tenant: TrustedTenantContext, @CurrentActor() actor: Actor) {
    return this.connections.start(tenant, actor);
  }

  @Contract(completeMicrosoftConsent)
  complete(
    @CurrentTenant() tenant: TrustedTenantContext,
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(completeMicrosoftConsent.body))
    body: z.output<typeof completeMicrosoftConsent.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.connections.complete(tenant, actor, body, correlationId);
  }

  @Contract(disconnectConnection)
  disconnect(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('connectionId', new ZodPipe(disconnectConnection.params.connectionId))
    connectionId: string,
    @Body(new ZodPipe(disconnectConnection.body)) _body: unknown,
    @CorrelationId() correlationId: string,
  ) {
    return this.connections.disconnect(tenant, connectionId, correlationId);
  }
}
