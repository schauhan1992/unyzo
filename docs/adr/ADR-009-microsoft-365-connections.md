# ADR-009: Microsoft 365 connections

- **Status:** Accepted for Phase 1 slice 1 (UNY-011 to UNY-013). Tested against a fake Microsoft only.
- **Date:** 2026-11-09
- **PRD references:** Sections 3.1, 6, 6.1, 6.2, 11 (AT-005, AT-016), DON'T 04, DON'T 05
- **Plan:** `docs/plans/phase-1-microsoft-inventory.md`, decisions D1 to D5

## Decision

### Read-only, app-only access

Unyzo requests exactly `LicenseAssignment.Read.All` and `User.Read.All` as **application**
permissions, through a separate inventory app registration (plan D5). A customer's admin grants them
once, through Microsoft's admin consent endpoint. Syncs then use short-lived tokens that Unyzo gets
for each tenant with its own credential (client credentials flow). **No per-customer secret or
refresh token is stored.** Tokens are cached in memory only, until shortly before they expire.

### Tying a tenant to the right organization

Microsoft warns that the `tenant` returned after consent can be forged. Unyzo accepts a callback only
when all of these hold:

1. **The state matches:** it is derived from a secret held by the browser that started the flow,
   together with the organization and the user, so a callback replayed by another user or into
   another organization fails. As with ADR-004, this needs no server-side record.
2. **The tenant matches the user (plan D2):** the tenant must equal the tenant of the caller's
   **current session** identity, which came from a validated Entra ID token. Users signed in with
   local development tokens can't connect anything.
3. **Access really works:** Unyzo gets a token for that tenant and reads `subscribedSkus` and one
   user. This proves consent was granted and that **both** permissions are present.
4. **One live connection per tenant (plan D1):** a partial unique index allows only one `ACTIVE` or
   `DEGRADED` connection per tenant across all organizations. It is enforced by the database even
   though row-level security hides other organizations' rows.

Mismatched tenants and second claims are refused and audited for the organization that attempted
them.

### Status

| Status         | Meaning                                                                              |
| -------------- | ------------------------------------------------------------------------------------ |
| `ACTIVE`       | Verified and usable                                                                  |
| `DEGRADED`     | Usable but with problems; used from slice 2                                          |
| `REVOKED`      | Microsoft refused access, for example because consent was removed; used from slice 2 |
| `DISCONNECTED` | Disconnected in Unyzo; used from slice 4                                             |

Connecting the same tenant again in the same organization reactivates the existing record, rather
than creating a duplicate.

### Errors are classified, never passed through

Graph and token failures map to a small set of kinds: not consented, forbidden, throttled,
unavailable, misconfigured or invalid response. Microsoft's error bodies are never returned to
clients or written to logs, because they can contain tenant details. Throttling honours
`Retry-After`, with a limited number of attempts and a capped wait.

## Deviation from the plan

The plan listed a `connection_consent_flows` table. The flow uses derived state instead, as sign-in
does (ADR-004). That leaves nothing to clean up and nothing for unauthenticated traffic to fill.

## Assumptions to confirm in the live session

- A tenant that has not consented makes the token request fail with a 4xx error. A wrong client
  secret returns `invalid_client`, which is treated as Unyzo's misconfiguration.
- A missing application permission makes the Graph call return 403.
- Microsoft's error codes are not used beyond this classification, so a change in their exact wording
  doesn't break anything.
