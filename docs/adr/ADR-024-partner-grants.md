# ADR-024: Partners and grants

- **Status:** Accepted for Phase 3 slice 2 (UNY-031, 032, 041). Decisions D27 to D30 confirmed by the
  owner on 2026-11-28. Tested against the database and API; not yet used by a real partner.
- **Date:** 2026-11-28
- **PRD references:** Sections 3 and 3.1 (the trust model), 8 (`POST /v1/relationships`), DO 06 and 07,
  DON'T 01 to 03, AT-003, AT-004, AT-016
- **Plan:** `docs/plans/phase-3-msp-and-actions.md`, sections 3.1 and 7
- **Builds on:** ADR-002 (tenancy and row-level security), ADR-003 (authorization)

## Decisions

### A partner gets in only through a live grant

The access guard keeps its first path: a member of the organization named in the request. A second
path is tried only when the person isn't a member. The request is let in only if all of these hold
at that moment:

- a grant names this person's membership in a partner organization, and that membership is active
- the partner and the customer organizations are both active
- the grant isn't revoked or expired
- its relationship is active

The guard checks this twice:

1. As the user, through a policy that lets a person see only the grants that name them.
2. As the customer, where the relationship is visible, so a revocation in between is never missed.

Nothing is cached: revoking applies to the next request (AT-004).

- **Only the grant's permissions apply.** The person's roles in their own organization never carry
  over, so a partner admin with a read grant can't manage the customer's partners.
- **One customer at a time,** with the customer's own row-level security, as ADR-002 planned.
  `TrustedTenantContext` carries the grant, and the transaction sets `app.via_grant_id`.

### What can be granted, for how long (D28, D29, D30)

- **Read and propose only:**
  - `org.read`, `connection.read`, `license.read`, `optimization.read`, `optimization.run`,
    `contract.read` and `license.action.propose`
  - never approving or executing changes, members, billing, audit or partner settings
  - one list, `GRANTABLE_PERMISSIONS`, used by the API, and a check constraint enforcing it in the
    database
- **At most a year,** checked by the API and by a check constraint. The default offered is 90 days.
- **A grant covers the customer's whole organization.** Per-connection limits can come later.

### Connecting (D27)

1. The customer creates a single-use code, valid 7 days. Only its SHA-256 is stored, and it is never
   logged or audited.
2. A partner (an MSP, reseller or distributor) presents the code. The invitation is visible only
   through `app.invitation_code_hash`, so codes can't be listed or guessed across customers.
3. The relationship starts pending. Only the customer approves or declines it.
4. Either side can end it, which revokes every grant on it in the same transaction.

### Row-level security

- **New policies:**
  - partners insert pending relationships
  - each side updates its own relationships
  - customers insert and update grants; partners may revoke them
  - a person sees the grants that name them, and the customers those grants open
  - a customer sees its active partners' staff, to choose whom to grant
- **Not while acting through a grant:** the "customer sees partners' staff" and "each side sees the
  other's name" policies don't apply when `app.acting_through_grant()` is true. Someone working for a
  customer never sees other partners' staff or names (AT-016), even if a query forgot to filter.
- **Policies avoid referring to each other in a loop,** which Postgres refuses. That's why the guard
  doesn't read relationships as the user.
- **Nothing is deleted.** Ended relationships, revoked grants and used codes stay as evidence.

### Audit

`audit_events` gains `via_grant_id` and `via_organization_id`. Every allowed and refused action by
partner staff is recorded in the customer's log with the grant and the partner, so the customer
sees who acted, for whom and under which grant.

## Consequences

- **Partner staff can now see customer data,** within a grant. This is the slice that makes
  cross-organization access possible, so its tests cover expiry, revocation, suspension, ending,
  wrong grants and two partners on one customer.
- **No queued partner work exists yet.** "Queued jobs blocked on revocation" (AT-004) applies from
  slice 4, when action requests arrive.
- **The customer's audit log** names partner staff by user ID; showing their names there comes with the
  audit screen.
