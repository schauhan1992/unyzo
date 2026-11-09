# ADR-005: Feature flags and platform roles

- **Status:** Accepted for UNY-009
- **Date:** 2026-11-08
- **PRD references:** Section 1 (Access rollout), 1.3, 3.1, DO 21, DON'T 02, DON'T 21

## Context

The PRD requires an invite-only beta in which a platform admin controls product, geography, partner
and public enrollment switches. Doing this needs both flags and a real platform admin, and until now
platform roles existed only as catalog entries that nobody could hold.

## Decision

### Flags

`packages/feature-flags` is the typed list of flags, so a mistyped key fails to compile. A migration
creates the matching rows, all off, and a test fails if the two differ. Platform admins can change a
flag's values but cannot invent new flags.

A flag has a default and optional overrides. **The most specific match wins:**

1. A specific organization
2. A country
3. An organization type, such as `MSP`
4. The flag's default

So a flag can be on for India but off for one organization there. Values are read from the database on
every check, so turning a flag off applies to the next request. Flags decide what is offered. They
**never grant access**, and permission checks still run separately.

### Only one flag gates anything today

`public_enrollment` replaces the `ORG_SELF_SERVICE_ENABLED` environment setting. The other flags are
registered for later phases, but no code reads them yet. Turning one on does nothing until its feature
ships, which is why the admin page says so.

### Platform roles

- `platform_role_assignments` is separate from organization memberships, so a platform role still
  cannot be held through a tenant, and a tenant role cannot reach platform routes.
- **A platform role gives no customer data access.** `platform_admin` holds only
  `platform.feature.manage`, and tenant routes still require an organization membership.
- The application cannot grant platform roles. Only the operator command
  `pnpm db:grant-platform-role` can, over a privileged connection.
- The application's database role has grants for changing flags, but row-level security also requires
  the current user to hold the permission. A bug in the API layer still cannot let an ordinary user
  change a flag.

### Platform audit log

`audit_events` requires an organization, so platform actions get their own append-only table, with the
same trigger protection. Attempts by non-admins are recorded too. A user can only ever record their
own denied attempt, not forge an allowed event.

### Admin screen location

The PRD's layout has a separate `apps/platform-admin`. For one screen, a second deployable app is not
justified, so this is a route in `apps/web`, available only to platform admins. Revisit this when the
platform section grows, or when it needs separate network restrictions.

## Consequences and known limits

- **Default-off is the safe failure:** with no row or override, a feature is off.
- **Overriding an organization doesn't check that it exists.** Platform admins deliberately cannot read
  organizations, so a mistyped ID has no effect rather than an error.
- **Viewing the platform audit log:** there is no API or screen yet. The data is being recorded.
- **Break-glass support access** remains a separate, unbuilt story.
- **No percentage rollouts or scheduling.** The PRD doesn't ask for them.
