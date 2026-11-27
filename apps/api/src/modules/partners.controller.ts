import { Body, Controller, Inject, Param } from '@nestjs/common';
import { routes } from '@unyzo/contracts';
import type { TrustedTenantContext } from '@unyzo/tenancy';
import type { z } from 'zod';
import { Contract } from '../http/contract.js';
import { CorrelationId, CurrentTenant } from '../http/request.js';
import { ZodPipe } from '../http/zod.pipe.js';
import { PartnersService } from './partners.service.js';

const {
  createPartnerInvitation,
  listPartnerInvitations,
  requestRelationship,
  listRelationships,
  approveRelationship,
  declineRelationship,
  endRelationship,
  listPartnerStaff,
  listGrants,
  createGrant,
  updateGrant,
  revokeGrant,
} = routes;

const relationshipId = new ZodPipe(approveRelationship.params.relationshipId);
const grantId = new ZodPipe(updateGrant.params.grantId);

/** Partners and grants (ADR-024). Each route needs partner.relationship.manage, by its contract. */
@Controller()
export class PartnersController {
  constructor(@Inject(PartnersService) private readonly partners: PartnersService) {}

  @Contract(createPartnerInvitation)
  createInvitation(
    @CurrentTenant() tenant: TrustedTenantContext,
    @CorrelationId() correlationId: string,
  ) {
    return this.partners.createInvitation(tenant, correlationId);
  }

  @Contract(listPartnerInvitations)
  invitations(@CurrentTenant() tenant: TrustedTenantContext) {
    return this.partners.listInvitations(tenant);
  }

  @Contract(requestRelationship)
  request(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Body(new ZodPipe(requestRelationship.body)) body: z.output<typeof requestRelationship.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.partners.requestRelationship(tenant, body.code, correlationId);
  }

  @Contract(listRelationships)
  relationships(@CurrentTenant() tenant: TrustedTenantContext) {
    return this.partners.listRelationships(tenant);
  }

  @Contract(approveRelationship)
  approve(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('relationshipId', relationshipId) id: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.partners.decide(tenant, id, 'approve', correlationId);
  }

  @Contract(declineRelationship)
  decline(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('relationshipId', relationshipId) id: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.partners.decide(tenant, id, 'decline', correlationId);
  }

  @Contract(endRelationship)
  end(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('relationshipId', relationshipId) id: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.partners.decide(tenant, id, 'end', correlationId);
  }

  @Contract(listPartnerStaff)
  staff(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('relationshipId', relationshipId) id: string,
  ) {
    return this.partners.staff(tenant, id);
  }

  @Contract(listGrants)
  grants(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('relationshipId', relationshipId) id: string,
  ) {
    return this.partners.listGrants(tenant, id);
  }

  @Contract(createGrant)
  createGrant(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('relationshipId', relationshipId) id: string,
    @Body(new ZodPipe(createGrant.body)) body: z.output<typeof createGrant.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.partners.createGrant(tenant, id, body, correlationId);
  }

  @Contract(updateGrant)
  updateGrant(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('grantId', grantId) id: string,
    @Body(new ZodPipe(updateGrant.body)) body: z.output<typeof updateGrant.body>,
    @CorrelationId() correlationId: string,
  ) {
    return this.partners.updateGrant(tenant, id, body, correlationId);
  }

  @Contract(revokeGrant)
  revokeGrant(
    @CurrentTenant() tenant: TrustedTenantContext,
    @Param('grantId', grantId) id: string,
    @CorrelationId() correlationId: string,
  ) {
    return this.partners.revokeGrant(tenant, id, correlationId);
  }
}
