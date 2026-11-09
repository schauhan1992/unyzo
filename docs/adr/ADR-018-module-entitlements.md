# ADR-018: Purchasable modules (entitlements)

- **Status:** Accepted: approved by the owner on 2026-11-09, as written. Businesses and MSPs can buy
  Migration Studio separately from license optimization. Nothing is built.
- **Date:** 2026-11-09
- **PRD references:** Amendment 001, section 1; section 5 (`saas_plans`, `saas_entitlements`,
  `saas_subscriptions`, `usage_meters`); UNY-039, UNY-040, UNY-054
- **Related:** ADR-005 (feature flags), ADR-017

## Decision

- **Modules:** `LICENSE_OPTIMIZATION` and `MIGRATION_STUDIO` for now. The inventory every connected
  organization gets is part of the base platform.
- **Plans:** a plan grants one or more modules, and can carry limits such as users assessed or
  migrated. An organization has an active subscription to a plan, and its **entitlements** say which
  modules it may use, until when, within which limits.
- **Enforcement:** each route contract gains an optional `module`. The access guard denies a route
  whose module the organization isn't entitled to, after the permission check: deny by default, and
  audited. The screens hide what isn't bought and say how to get it.
- **Partners:** an MSP acting for a customer (Phase 3 grants) uses the customer's entitlement, or the
  partner's own where a plan allows it. Which one is decided when grants are built.
- **Usage:** migration fees are metered (for example per migrated user or per gigabyte) in
  `usage_meters`, recorded by validated outcomes, not by attempts.
- **Feature flags** (ADR-005) stay for betas and rollouts. They never stand in for what a customer
  paid for.

## Consequences

- **License optimization gets gated** (UNY-021 to UNY-030), which is ungated today. When entitlements
  ship, every existing organization is granted `LICENSE_OPTIMIZATION` so nothing breaks.
- **The connection feature flag stays:** it gates a beta, not a purchase.
