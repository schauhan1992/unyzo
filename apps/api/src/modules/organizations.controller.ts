import { Body, Controller, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import type { Permission } from '@unyzo/authorization';
import { ORGANIZATION_TYPES } from '@unyzo/database';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import { z } from 'zod';
import { AuthenticatedOnly, RequirePermission } from '../http/access.js';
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

// Strict schemas reject unknown fields. A forged organization_id fails validation, and the tenant
// always comes from the verified context (PRD AT-002).
const createOrganization = z.strictObject({
  name: z.string().trim().min(1).max(200),
  type: z.enum(ORGANIZATION_TYPES),
  countryCode: z.string().regex(/^[A-Z]{2}$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
});

@Controller('v1/organizations')
export class OrganizationsController {
  constructor(
    @Inject(OrganizationsService) private readonly organizations: OrganizationsService,
    @Inject(FeatureFlagsService) private readonly flags: FeatureFlagsService,
  ) {}

  @AuthenticatedOnly()
  @Post()
  async create(
    @CurrentActor() actor: Actor,
    @Body(new ZodPipe(createOrganization)) body: z.output<typeof createOrganization>,
    @CorrelationId() correlationId: string,
  ) {
    const open = await this.flags.isEnabledForUser(actor.userId, 'public_enrollment', {
      countryCode: body.countryCode,
      organizationType: body.type,
    });
    if (!open) throw new ApiError(403, 'FEATURE_DISABLED', 'Unyzo is invite-only at the moment');
    return this.organizations.create(actor.userId, body, correlationId);
  }

  @RequirePermission('org.read')
  @Get('current')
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

  @RequirePermission('org.read')
  @Get('current/members')
  async members(@CurrentTenant() tenant: TrustedTenantContext) {
    return { data: await this.organizations.listMembers(tenant) };
  }

  @RequirePermission('org.members.manage')
  @Post('current/members/:membershipId/suspend')
  @HttpCode(200)
  suspend(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('membershipId', new ZodPipe(z.uuid())) id: string,
    @Body(new ZodPipe(z.strictObject({}).optional())) _body: unknown,
    @CorrelationId() correlationId: string,
  ) {
    return this.organizations.suspendMember(tenant, id, correlationId);
  }
}
