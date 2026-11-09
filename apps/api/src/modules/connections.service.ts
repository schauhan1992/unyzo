import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { recordAllowed, recordDenied } from '@unyzo/auditing';
import { queueSync } from '@unyzo/inventory';
import { providerConnections } from '@unyzo/database';
import {
  buildAdminConsentUrl,
  GraphClient,
  MicrosoftError,
  verifyInventoryAccess,
} from '@unyzo/microsoft-graph';
import { withTenantTransaction, type TrustedTenantContext } from '@unyzo/tenancy';
import { and, asc, eq } from 'drizzle-orm';
import type pg from 'pg';
import type { ApiConfig } from '../config.js';
import { ApiError } from '../http/errors.js';
import { actorMicrosoftTenant, type Actor } from '../http/request.js';
import { API_CONFIG, MICROSOFT_GRAPH, PG_POOL } from '../tokens.js';
import { FeatureFlagsService } from './feature-flags.service.js';

export const MICROSOFT_CONSENT_CALLBACK_PATH = '/connections/microsoft/callback';
const FLOW_SECRET = /^[A-Za-z0-9_-]{43}$/;
const ONE_LIVE_PER_TENANT = 'provider_connections_one_live_per_tenant';

const connectionColumns = {
  id: providerConnections.id,
  provider: providerConnections.provider,
  tenantId: providerConnections.externalTenantId,
  status: providerConnections.status,
  connectedAt: providerConnections.connectedAt,
  lastVerifiedAt: providerConnections.lastVerifiedAt,
  lastSyncedAt: providerConnections.lastSyncedAt,
  lastSyncError: providerConnections.lastSyncError,
};

function isOneLivePerTenantViolation(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string; constraint?: string } } | null)?.cause;
  return cause?.code === '23505' && cause.constraint === ONE_LIVE_PER_TENANT;
}

/** Microsoft 365 connections, read-only and app-only (ADR-009). */
@Injectable()
export class ConnectionsService {
  private readonly logger = new Logger('Connections');

  constructor(
    @Inject(PG_POOL) private readonly pool: pg.Pool,
    @Inject(API_CONFIG) private readonly config: ApiConfig,
    @Inject(MICROSOFT_GRAPH) private readonly graph: GraphClient | null,
    @Inject(FeatureFlagsService) private readonly flags: FeatureFlagsService,
  ) {}

  list(tenant: TrustedTenantContext) {
    return withTenantTransaction(this.pool, tenant, (db) =>
      db
        .select(connectionColumns)
        .from(providerConnections)
        .where(eq(providerConnections.organizationId, tenant.organizationId))
        .orderBy(asc(providerConnections.connectedAt)),
    );
  }

  async start(tenant: TrustedTenantContext, actor: Actor) {
    await this.requireReady(tenant, actor);
    const flowSecret = randomBytes(32).toString('base64url');
    return {
      consentUrl: buildAdminConsentUrl({
        clientId: this.inventoryClientId(),
        redirectUri: `${this.config.WEB_BASE_URL}${MICROSOFT_CONSENT_CALLBACK_PATH}`,
        state: this.consentState(flowSecret, tenant),
      }),
      flowSecret,
    };
  }

  async complete(
    tenant: TrustedTenantContext,
    actor: Actor,
    body: { tenantId: string; state: string; flowSecret: string },
    correlationId: string,
  ) {
    const { graph, userTenantId } = await this.requireReady(tenant, actor);

    if (!this.stateMatches(body.flowSecret, body.state, tenant)) {
      throw new ApiError(
        400,
        'CONSENT_FLOW_INVALID',
        'That connection attempt could not be completed',
      );
    }

    // Microsoft warns that this value can be forged, so it is only accepted when it matches the
    // tenant of the caller's own validated sign-in (plan D2).
    const tenantId = body.tenantId.trim().toLowerCase();
    if (tenantId !== userTenantId) {
      await this.auditDenial(tenant, correlationId, 'connection.tenant_mismatch', tenantId);
      throw new ApiError(
        403,
        'TENANT_MISMATCH',
        'You can only connect the Microsoft 365 tenant you are signed in with',
      );
    }

    await this.verifyAccess(graph, tenantId, correlationId);

    try {
      return await this.save(tenant, tenantId, correlationId);
    } catch (error) {
      if (!isOneLivePerTenantViolation(error)) throw error;
      await this.auditDenial(
        tenant,
        correlationId,
        'connection.tenant_already_connected',
        tenantId,
      );
      throw new ApiError(
        409,
        'TENANT_ALREADY_CONNECTED',
        'This Microsoft 365 tenant is already connected to another Unyzo organization',
      );
    }
  }

  private async requireReady(tenant: TrustedTenantContext, actor: Actor) {
    if (!(await this.flags.isEnabledForTenant(tenant, 'microsoft_connect'))) {
      throw new ApiError(
        403,
        'FEATURE_DISABLED',
        'Microsoft 365 connections are not enabled for this organization yet',
      );
    }
    if (!this.graph) {
      throw new ApiError(
        503,
        'MICROSOFT_NOT_CONFIGURED',
        'Microsoft 365 connections are not set up on this server',
      );
    }
    const userTenantId = actorMicrosoftTenant(actor);
    if (!userTenantId) {
      throw new ApiError(
        403,
        'MICROSOFT_ACCOUNT_REQUIRED',
        'Sign in with your Microsoft work account to connect your tenant',
      );
    }
    return { graph: this.graph, userTenantId };
  }

  private inventoryClientId(): string {
    const clientId = this.config.MICROSOFT_INVENTORY_CLIENT_ID;
    if (!clientId) throw new Error('Inventory app is not configured');
    return clientId;
  }

  private consentState(flowSecret: string, tenant: TrustedTenantContext): string {
    // Bound to the organization and user, so a callback replayed by anyone else fails.
    return createHmac('sha256', flowSecret)
      .update(`microsoft-consent|${tenant.organizationId}|${tenant.userId}`)
      .digest('base64url');
  }

  private stateMatches(flowSecret: string, state: string, tenant: TrustedTenantContext): boolean {
    if (!FLOW_SECRET.test(flowSecret)) return false;
    const expected = Buffer.from(this.consentState(flowSecret, tenant));
    const received = Buffer.from(state);
    return expected.length === received.length && timingSafeEqual(expected, received);
  }

  private async verifyAccess(graph: GraphClient, tenantId: string, correlationId: string) {
    let missing: string | null;
    try {
      ({ missing } = await verifyInventoryAccess(graph, tenantId));
    } catch (error) {
      if (!(error instanceof MicrosoftError)) throw error;
      this.logger.warn(
        `Tenant verification failed kind=${error.kind} correlationId=${correlationId}`,
      );
      if (error.kind === 'not_consented') {
        throw new ApiError(
          400,
          'CONSENT_NOT_GRANTED',
          'Microsoft did not confirm access. Ask a Microsoft 365 administrator to approve Unyzo.',
        );
      }
      if (error.kind === 'misconfigured') {
        throw new ApiError(
          503,
          'MICROSOFT_NOT_CONFIGURED',
          'Microsoft 365 connections are not set up correctly on this server',
        );
      }
      throw new ApiError(502, 'MICROSOFT_UNAVAILABLE', 'Microsoft 365 could not be reached');
    }
    if (missing) {
      throw new ApiError(
        400,
        'MISSING_PERMISSIONS',
        'Unyzo was approved without all the read-only permissions it needs',
        { missing },
      );
    }
  }

  private save(tenant: TrustedTenantContext, tenantId: string, correlationId: string) {
    return withTenantTransaction(this.pool, tenant, async (db, client) => {
      const [existing] = await db
        .select({ id: providerConnections.id })
        .from(providerConnections)
        .where(
          and(
            eq(providerConnections.organizationId, tenant.organizationId),
            eq(providerConnections.provider, 'MICROSOFT_365'),
            eq(providerConnections.externalTenantId, tenantId),
          ),
        );
      const now = new Date();
      let saved;
      if (existing) {
        [saved] = await db
          .update(providerConnections)
          .set({
            status: 'ACTIVE',
            connectedByUserId: tenant.userId,
            lastVerifiedAt: now,
            updatedAt: now,
          })
          .where(eq(providerConnections.id, existing.id))
          .returning(connectionColumns);
      } else {
        [saved] = await db
          .insert(providerConnections)
          .values({
            id: randomUUID(),
            organizationId: tenant.organizationId,
            provider: 'MICROSOFT_365',
            externalTenantId: tenantId,
            status: 'ACTIVE',
            connectedByUserId: tenant.userId,
          })
          .returning(connectionColumns);
      }
      if (!saved) throw new Error('Connection was not saved');
      // The first inventory sync commits with the connection itself (ADR-010).
      await queueSync(client, {
        organizationId: tenant.organizationId,
        connectionId: saved.id,
        trigger: 'CONNECTED',
        userId: tenant.userId,
      });
      await recordAllowed(db, tenant, {
        action: 'connection.connected',
        correlationId,
        targetType: 'connection',
        targetId: saved.id,
        metadata: { provider: 'MICROSOFT_365', tenantId, reactivated: existing !== undefined },
      });
      return saved;
    });
  }

  private async auditDenial(
    tenant: TrustedTenantContext,
    correlationId: string,
    action: string,
    tenantId: string,
  ) {
    try {
      await recordDenied(this.pool, {
        organizationId: tenant.organizationId,
        actorUserId: tenant.userId,
        action,
        correlationId,
        targetType: 'microsoft_tenant',
        targetId: tenantId,
      });
    } catch (error) {
      this.logger.error(
        `Could not audit ${action} correlationId=${correlationId} ${error instanceof Error ? error.name : 'Unknown'}`,
      );
    }
  }
}
