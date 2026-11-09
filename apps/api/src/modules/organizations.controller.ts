import { Body, Controller, Inject, Param } from '@nestjs/common';
import type { Permission } from '@unyzo/authorization';
import { routes } from '@unyzo/contracts';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { ApiError } from '../http/errors.js';
import {
  CorrelationId,
  CurrentActor,
  CurrentPermissions,
  CurrentTenant,
  type Actor,
} from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { FeatureFlagsService } from './feature-flags.service.js';
import { OrganizationsService } from './organizations.service.js';

// Request schemas are strict and come from the contracts. A forged organization_id fails validation,
// and the tenant always comes from the verified context (PRD AT-002).
const { createOrganization, suspendMember } = routes;

@Controller()
export class OrganizationsController {
  constructor(
    @Inject(OrganizationsService) private readonly organizations: OrganizationsService,
    @Inject(FeatureFlagsService) private readonly flags: FeatureFlagsService,
  ) {}

  @Contract(createOrganization)
  async create(
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(createOrganization.body)) body: z.output<typeof createOrganization.body>,
    @CorrelationId() correlationId: string,
  ) {
    const open = await this.flags.isEnabledForUser(actor.userId, 'public_enrollment', {
      countryCode: body.countryCode,
      organizationType: body.type,
    });
    if (!open) throw new ApiError(403, 'FEATURE_DISABLED', 'Unyzo is invite-only at the moment');
    return this.organizations.create(actor.userId, body, correlationId);
  }

  @Contract(routes.currentOrganization)
  async current(
    @CurrentTenant() tenant: TrustedTenantContext,
    @CurrentPermissions() permissions: ReadonlySet<Permission>,
  ) {
    const organization = await this.organizations.getCurrent(tenant);
    return {
      ...organization,
      permissions: [...permissions].sort(),
      features: await this.flags.enabledForOrganization(tenant, organization),
    };
  }

  @Contract(routes.listMembers)
  async members(@CurrentTenant() tenant: TrustedTenantContext) {
    return { data: await this.organizations.listMembers(tenant) };
  }

  @Contract(suspendMember)
  suspend(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('membershipId', new ZodPipe(suspendMember.params.membershipId)) id: string,
    @Body(new ZodPipe(suspendMember.body)) _body: unknown,
    @CorrelationId() correlationId: string,
  ) {
    return this.organizations.suspendMember(tenant, id, correlationId);
  }
}
