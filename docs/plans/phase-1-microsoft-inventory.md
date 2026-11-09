# Phase 1 plan: Microsoft 365 connection and license inventory

- **Status:** Approved by the owner on 2026-11-09, with decisions D1 to D4 confirmed (section 10).
  Slices 1 to 5 and CSV export (D8) are done. The live session ran on 2026-11-09 against a test tenant
  with no licenses, so license and group checks still need a licensed tenant
  (`docs/runbooks/microsoft-inventory-setup.md`).
- **Date:** 2026-11-09
- **PRD scope:** UNY-011 to UNY-020 (Section 10, Phase 1), with Sections 3.1, 5, 6, 6.1, 6.2, 6.3 and
  11 (AT-005 to AT-009)
- **Exit criterion (PRD):** a complete, timestamped, read-only inventory, with clear handling of
  partial results

## 1. What Phase 1 delivers

A business connects its Microsoft 365 tenant, with read-only access. Unyzo then keeps an up-to-date
inventory of:

- **Licenses:** each product the tenant has bought, with purchased, assigned and available counts
- **Users:** each user, and whether their account is enabled
- **Assignments:** which user holds which license, and whether it was **assigned directly or
  inherited from a group**

Each sync is timestamped and either complete or clearly marked as partial. The business can see when
data was last refreshed, disconnect, and reconnect.

**Not in Phase 1:** usage reports, savings, recommendations or any change to licenses. Those are
Phases 2 and 3. No connections by a partner on a customer's behalf, which needs Phase 3 grants. No
Google Workspace.

## 2. Microsoft facts this plan relies on

Checked against Microsoft's documentation on 2026-11-09. They still need confirming in the live
session (section 9).

| Need                        | Microsoft Graph call                                                                                                                              | Least-privileged application permission |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| License products and counts | `GET /subscribedSkus` (not paginated; `$select` only)                                                                                             | `LicenseAssignment.Read.All`            |
| Users and their licenses    | `GET /users?$select=id,userPrincipalName,displayName,accountEnabled,assignedLicenses,licenseAssignmentStates&$top=999` (follow `@odata.nextLink`) | `User.Read.All`                         |

- **Direct or inherited:** each `licenseAssignmentStates` entry has `assignedByGroup`. It is empty for
  a direct assignment, or holds the group's ID when the license is inherited. It also carries a
  `state` (`Active`, `ActiveWithError`, `Disabled`, `Error`) and an `error` code.
- **Throttling:** Graph returns `429` with a `Retry-After` header. Unyzo waits for that delay. If
  there's no header, it falls back to exponential backoff.
- **Admin consent:** `https://login.microsoftonline.com/organizations/v2.0/adminconsent` with
  `scope=https://graph.microsoft.com/.default`. Success returns `tenant`, `admin_consent=True` and
  `state`.
- **Security warning from Microsoft:** the returned `tenant` value can be forged, so it must never be
  trusted on its own. See section 4.

## 3. Design

### Read-only, app-only access with no per-customer secrets

Unyzo uses **application permissions** granted by each customer's admin, because syncs run in the
background with no user present. Unyzo then gets short-lived tokens for each tenant using **its own
app credential**. So:

- **No refresh tokens:** there are no per-customer refresh tokens or secrets to store. Unyzo stores
  only the tenant's ID and the connection's status.
- **One credential:** the only secret is Unyzo's own app credential. It moves to Key Vault with
  UNY-007, and Microsoft recommends a certificate over a client secret.
- **Two permissions only:** the app requests exactly `LicenseAssignment.Read.All` and `User.Read.All`.
  It never requests write permissions in Phase 1 (PRD DON'T 04).

### Sign-in and inventory: same app or separate apps (decision D5)

Phase 0 sign-in uses an Entra app that only signs users in. Reading inventory needs the two
application permissions above. One app registration could do both:
Unyzo only needs the same client ID in both settings. The recommendation is **two apps**, confirmed
on 2026-11-09, because:

- **Separate revocation:** a customer can remove data access by deleting the inventory app, and their
  users can still sign in. With one app, removing access also stops sign-in.
- **Smaller blast radius:** the inventory credential can read every connected tenant's users and
  licenses. Kept apart from the sign-in credential, it can be held only where syncs run (UNY-007).
- **Clearer review:** a customer's admin sees a sign-in app that asks for nothing, and an inventory
  app that asks for exactly two read-only permissions.

(An earlier version of this plan said one app would show users a directory consent prompt at sign-in.
It wouldn't: sign-in asks only for the scopes it requests.)

### Data model (one numbered migration per slice)

Every table has `organization_id`, composite foreign keys to its parent, and forced row-level
security, as the Phase 0 coverage test requires.

| Table                      | Purpose                                                                                                                                                           |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider_connections`     | One per connected tenant: provider, tenant ID, status (`PENDING`, `ACTIVE`, `DEGRADED`, `REVOKED`, `DISCONNECTED`), granted permissions, and last successful sync |
| `connection_consent_flows` | Short-lived record of a started consent, bound to the organization and the user who started it (section 4)                                                        |
| `sync_runs`                | One per sync: status (`QUEUED`, `RUNNING`, `COMPLETE`, `PARTIAL`, `FAILED`), checkpoint, counts, timestamps, error codes                                          |
| `tenant_skus`              | Per product: SKU ID, part number, purchased (enabled, warning, suspended, locked out), assigned count, status                                                     |
| `provider_users`           | Per user: object ID (never the UPN as a key), display name, UPN for display only, enabled                                                                         |
| `license_assignments`      | User, SKU, direct or group (with the group ID), state, error code, disabled plans                                                                                 |

**Snapshots:** each sync writes into its own run. When it finishes completely, a single transaction
marks it the connection's current snapshot. A sync that fails or stops part-way **never replaces**
the last complete snapshot. The UI shows the older data with a clear "last complete sync" time and a
partial-sync warning (PRD DO 16).

### How a sync runs

- **Trigger:** connecting, a manual "Sync now", or a schedule (default daily, see D6). Each writes a
  `connection.sync_requested` event through the outbox (ADR-006).
- **Worker:** the worker turns that event into a queued `sync_run`. Sync runs are processed separately
  from the outbox, because one sync can take minutes and can't hold a database transaction open.
- **Pages:** each page of users is committed separately, with the `@odata.nextLink` saved as a
  checkpoint. A crashed worker resumes from the last committed page (AT-007, AT-020).
- **Limits:** at most one sync per tenant at a time. Throttling honours `Retry-After` (AT-008).
- **Revocation:** if the customer removes consent or Unyzo is disconnected, the next token request or
  Graph call fails. The run stops, the connection becomes `REVOKED`, and queued runs are blocked
  (AT-004 and AT-019 pattern).

## 4. Security: tying a tenant to the right customer

The risk: someone in organization A starts the connect flow, then sends back a callback naming
organization B's tenant, which B had already consented to. Without a check, A would be reading B's
licenses and users.

**Protections:**

1. **Bound flow:** the connect flow is bound to the organization, the user and the browser, with a
   single-use, expiring state value. This reuses the Phase 0 sign-in approach.
2. **Tenant must match the signed-in user's tenant:** the tenant in the callback must equal the tenant
   in the signed-in user's own Entra identity. That identity comes from a validated ID token
   (ADR-004), not from the callback. Recommended in decision D2.
3. **One live connection per tenant:** a tenant can have only one active connection across Unyzo. A
   second claim is refused and audited (D1, carried over from ADR-002).
4. **Proof the tenant really consented:** before a connection goes `ACTIVE`, Unyzo gets a token for
   that tenant and makes a real read.

Demo sign-in has no Microsoft tenant, so in local development this check is simulated by the fake
Microsoft service only.

## 5. Delivery order: thin slices, each tested and demoable

| Slice                    | Stories           | What you can see at the end                                                                                                       |
| ------------------------ | ----------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 1. Connect               | UNY-011, 012, 013 | "Connect Microsoft 365" completes against a fake Microsoft; the connection is `ACTIVE`; forged and mismatched tenants are refused |
| 2. License inventory     | UNY-014, 017, 018 | A sync fills license counts; partial, throttled and failed runs are visible and keep the last good data                           |
| 3. Users and assignments | UNY-015, 016      | Users with direct and group-inherited licenses; resumes after a crash; big tenants (50,000+ users) page correctly                 |
| 4. Screens and lifecycle | UNY-019, 020      | Connections page, license dashboard, users list, "last synced" and warnings, disconnect and reconnect                             |
| 5. Live session          | All               | Real tenant: sign-in (UNY-003 checks), consent, first real sync, results recorded                                                 |

Each slice follows the Phase 0 standard: an ADR where a decision is made, tests first for risky
logic, deliberate breaks to prove the tests, and green CI before moving on.

## 6. Feature flag

`microsoft_connect` (ADR-005) controls access. It's off by default and enabled per organization for
the beta. Its `inUse` setting changes to `true` when slice 1 ships.

## 7. Tests (PRD acceptance tests in Phase 1)

| ID     | Scenario                                       | How it is tested                                                                           |
| ------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| AT-005 | Invalid state or nonce on the consent callback | API tests against the fake Microsoft                                                       |
| AT-006 | Expired or revoked access                      | Fake token endpoint refuses; connection becomes `REVOKED`; no secrets in responses or logs |
| AT-007 | Sync interrupted                               | Kill a run mid-way; it resumes; no duplicate users or assignments                          |
| AT-008 | Microsoft returns 429                          | Fake Graph sends `Retry-After`; the worker waits, with a limited number of retries         |
| AT-009 | Group-inherited license                        | Stored as inherited, with the group ID; never shown as directly removable                  |
| AT-016 | Same tenant claimed twice                      | Second claim refused and audited                                                           |
| (new)  | Tenant in the callback doesn't match the user  | Refused and audited (section 4)                                                            |

The fake Microsoft service extends the Phase 0 fake Entra with the token endpoint for app-only access,
paginated users, `subscribedSkus`, throttling, failures and revoked consent.

## 8. Risks

- **Large tenants:** 100,000 users means more than 100 Graph pages per sync. Paging, checkpoints and
  throttling are built for this from slice 3, and tested with generated data.
- **Throttling across all customers:** limits apply per app across tenants as well, so the worker
  limits concurrency globally, not only per tenant.
- **Groups:** inherited licenses show a group ID, not a name, unless group names are approved (D3).
- **The live session may change details:** if real responses differ from the documentation, slice 5
  may need fixes. That's why it's in the plan, not after it.

## 9. Live session (slice 5), about 30–45 minutes, with you

1. Register the sign-in and inventory apps (D5) in a test tenant, with the `amr` claim.
2. Run the 10 sign-in checks from `docs/runbooks/entra-sign-in-setup.md` (UNY-003).
3. Admin consent for inventory, then the first real sync.
4. Compare Unyzo's numbers with the Microsoft 365 admin center: purchased, assigned, and a few users'
   licenses.
5. Record the results in a runbook, and mark UNY-003 and UNY-011 to UNY-020 done, or list the fixes.

## 10. Decisions

On 2026-11-09 the owner confirmed D1 to D4 as recommended below. D5 and D6 stand as recommended
unless the owner changes them.

| #   | Decision                                                                 | Outcome                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Can a Microsoft tenant be connected to more than one Unyzo organization? | **No, only one active connection per tenant.** It prevents conflicting claims. Partners get access through customer grants in Phase 3, not their own connection.                 |
| D2  | Who can connect a tenant?                                                | **Only a user signed in with an account from that same tenant,** who also has `connection.authorize` in the Unyzo organization. This blocks the tenant-swap attack in section 4. |
| D3  | Show group names for inherited licenses?                                 | **Group IDs only for now.** Names need an extra read permission (group read access) that every customer would have to approve. Revisit in Phase 2.                               |
| D4  | Show the tenant's own display name and domains?                          | **No.** This needs `Organization.Read.All`. Use the Unyzo organization's name for now.                                                                                           |
| D5  | Separate Entra apps for sign-in and inventory?                           | **Yes, two apps.** Separate revocation, a smaller blast radius and clearer review (section 3).                                                                                   |
| D6  | How often to sync automatically?                                         | **Daily, plus "Sync now".** Increase later if customers need fresher data.                                                                                                       |
| D7  | What happens to synced data after a disconnect?                          | **Kept for 30 days, clearly marked, then deleted.** Confirmed by the owner on 2026-11-09. The same applies when access is removed in Microsoft (ADR-012).                        |
| D8  | Filters and exports in slice 4?                                          | **Search and filters in slice 4; CSV export in its own slice afterwards.** Confirmed by the owner on 2026-11-09.                                                                 |
