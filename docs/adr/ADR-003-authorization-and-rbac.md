# ADR-003: Authentication boundary, authorization and RBAC

- **Status:** Accepted for the Phase 0 first slice
- **Date:** 2026-11-07
- **PRD references:** Sections 2, 3.1, 3.2, DO 06, DON'T 02, DON'T 03, DON'T 17

## Decision

### Routes are denied by default

One global guard reads a policy declared on each route: `@Public()`, `@AuthenticatedOnly()` or
`@RequirePermission(...)`. A route with no policy returns 403, so forgetting a decorator fails closed.

Request flow:

1. Verify the bearer token through `AuthProvider`.
2. Find the user by exact `(issuer, subject)`. Email and UPN are never used as identifiers.
3. Verify active membership in the organization named by `x-organization-id`.
4. Load that membership's roles, and check the required permission.
5. Create the `TrustedTenantContext`.

Steps 3 and 4 read the database on every request, so suspending a member takes effect immediately.
Denied attempts are audited. Non-members get the same response whether or not the organization
exists, which prevents probing for organization IDs.

### Permission registry

`packages/authorization` is the canonical definition of permission names (PRD 3.2) and role policies.
The compiler rejects unknown permission names. Migration `0002` mirrors the registry in the database
for referential integrity and reporting, and a test fails if they differ. Runtime decisions use the
registry, so there is no ad hoc `role === 'admin'` logic anywhere.

### Role policy decisions

These are defaults derived from PRD Section 2. The owner should confirm them before Phase 3.

- **Separation of duties:** the business owner can approve license actions but not execute them, and
  the IT admin can execute but not approve.
- **Partner roles carry no customer-resource permissions.** License, connection and migration access
  for partner staff will come only from explicit customer grants in Phase 3.
- **Platform roles cannot be assigned through a tenant membership,** which the schema enforces.
  `platform_admin` holds only `platform.feature.manage`. Support access requires the break-glass flow
  in a later story.
- **`org.members.manage` is limited to owners and partner admins.** Together with the block on
  suspending yourself, and a per-organization lock around suspension, this guarantees that an
  organization keeps at least one active manager.

### Authentication providers

`AuthProvider` has one method: turn a bearer token into a verified `(issuer, subject)`.

- `OidcJwtAuthProvider` is real validation: JWKS signature, an asymmetric algorithm allowlist, issuer,
  audience and expiry. Its tests use locally generated keys. It has not been exercised against a real
  identity provider, which remains open under UNY-003.
- `DevAuthProvider` signs short-lived local tokens for seeded synthetic users. It refuses to construct
  when `NODE_ENV=production`, and configuration validation also rejects it.

MFA is delegated to the identity provider and is not enforced by this slice. Unknown identities are
rejected with 401, because invite and registration flows are not built yet.

## Consequences

- Custom per-customer roles would require moving runtime decisions to the database. Not needed now.
- The tenant guard performs a small number of queries on every request. Caching is deliberately
  avoided because it would delay revocation.
