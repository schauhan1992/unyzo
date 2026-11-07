# ADR-002: Tenancy and row-level security

- **Status:** Accepted for the Phase 0 first slice
- **Date:** 2026-11-07
- **PRD references:** Sections 3.1, 5.1, 5.2, 11 (AT-001, AT-002, AT-003, AT-016), DON'T 01, DON'T 02

## Context

A cross-tenant leak has a zero-tolerance target. Application checks alone are one forgotten `WHERE`
away from a breach, so the database must enforce isolation independently.

## Decision

### Two layers, both required

1. **API:** a global guard authenticates the caller, verifies active membership in the requested
   organization, and checks the route's permission. Only then does it create a tenant context.
2. **Database:** every tenant-owned table has `ENABLE` and `FORCE ROW LEVEL SECURITY`. A missing
   context matches no rows.

### Database roles

| Role             | Used by               | Attributes                                                            |
| ---------------- | --------------------- | --------------------------------------------------------------------- |
| `postgres`       | Local bootstrap, seed | Superuser. Never used by the API.                                     |
| `unyzo_migrator` | Migrations            | Owns tables. No superuser, no `BYPASSRLS`. `FORCE` applies to it.     |
| `unyzo_app`      | Running API           | No superuser, no `BYPASSRLS`. Holds only the grants each table needs. |

The API checks its own role at startup and refuses to run if it has superuser or `BYPASSRLS`.

### Tenant context

- Context is set with `set_config(name, value, true)` inside an explicit transaction. It is
  transaction-local, so returning a connection to the pool cannot carry it to the next request.
- `TrustedTenantContext` is a branded type that the access guard creates after verifying membership.
  The value comes from the `x-organization-id` header, but only as a request that gets verified. An
  `organization_id` in a request body is never used, and strict schemas reject it.
- Pooled isolation is tested with a one-connection pool and with concurrent mixed-tenant load.

### Schema corrections to the PRD

PRD 5 lists `tenant_skus`, `provider_users` and `license_assignments` without `organization_id`,
while PRD 3.1 requires it on all tenant-owned records. **Section 3.1 wins.** Those tables arrive in
Phase 1 and must carry `organization_id` with composite FKs to their parents.

Composite FKs make cross-tenant references impossible at the schema level, for example
`role_assignments (organization_id, membership_id)` to
`organization_members (organization_id, id)`.

### Tables that need different policies

| Table                                         | Rule                                                                                                  |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `users`                                       | Global, so no `organization_id`. Visible only as yourself or as a member of the current organization. |
| `external_identities`                         | Visible only for the exact issuer and subject being authenticated. There is no enumeration path.      |
| `organization_members`                        | Current organization's rows, plus your own memberships, so that the organization switcher works.      |
| `organizations`                               | Current organization, or one where you hold an active membership.                                     |
| `organization_relationships`, `access_grants` | Visible to both sides. The application cannot write them in this slice.                               |
| `permissions`, `roles`, `role_permissions`    | Global catalog. No RLS. The application can only read.                                                |
| `audit_events`                                | Current organization only. Insert and read only, and a trigger blocks changes for every role.         |

### Creating an organization

The server generates the new ID, sets it as the transaction's context, and then inserts the
organization, the owner membership, the role assignment and the audit event together. This avoids a
`SECURITY DEFINER` function, which would be a broader bypass to reason about.

### Partner access

**A relationship grants nothing.** In this slice a partner user without a membership in the customer
organization is always denied, even with an active relationship and an active grant row. Grant
evaluation is Phase 3 (UNY-031), and it is denied until it exists rather than half-implemented.
When built, portfolio views will query one customer at a time, each checked against a grant. No
policy will bypass RLS for partners.

### Recording denied attempts

An attempt against another organization must be visible to that organization's auditors. The guard
writes the event in its own transaction, with context set to the target organization, through a
helper that performs only that single insert. If the audit write fails, the request is still denied
and the failure is logged.

## Decision pending owner review

**One active connection per Microsoft tenant.** Phase 1 should add a partial unique index on
`provider_connections (provider, external_tenant_id)`, so two organizations cannot both claim one
tenant. Confirm this before UNY-012.

## Alternatives rejected

- **Schema or database per tenant:** strong isolation, but expensive migrations and cross-customer
  partner reporting.
- **`SET` at session level:** unsafe with pooled connections, because context can outlive a request.
- **App-layer filtering only:** rejected by the PRD and by the zero-tolerance target.

## Consequences

- Every query needs a transaction, which adds a few round trips per request. This is accepted for
  now and should be measured against the PRD 11.1 targets in Phase 5.
- An external pooler in transaction mode remains compatible, because context is transaction-local.
- New tables default to failing the RLS coverage test until they have policies or are deliberately
  added to its allowlist.
