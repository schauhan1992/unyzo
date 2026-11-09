# ADR-011: Users and license assignments

- **Status:** Accepted for Phase 1 slice 3 (UNY-015, UNY-016). Tested against a fake Microsoft only.
- **Date:** 2026-11-09
- **PRD references:** Sections 5.1, 6.2, 6.3, 11 (AT-007, AT-008, AT-009, AT-020), DO 16
- **Builds on:** ADR-009 (Microsoft connections), ADR-010 (license inventory sync)
- **Plan:** `docs/plans/phase-1-microsoft-inventory.md`, sections 3 and 5

## Context

Slice 2 read one small, unpaginated list: the tenant's license products. Users are different. A large
tenant has 100,000 users or more, Graph returns at most 999 per page, and a sync can take minutes. A
worker can crash or be throttled part-way through. The PRD requires that an interrupted sync resumes
without duplicates (AT-007), and that group-inherited licenses are never shown as directly removable
(AT-009).

## Decision

### A run has stages, and saves its place after every page

`sync_runs` gains a `stage` (`LICENSES`, then `USERS`, then `FINALIZING`) and a `next_link`. A run:

1. **Licenses:** reads `subscribedSkus` and saves it, moving to `USERS`.
2. **Users:** reads one page of users at a time. Each page is saved **in one transaction with the
   link to the next page**. After the last page the stage becomes `FINALIZING`.
3. **Finalizing:** counts what was stored and makes the run the connection's current snapshot, as in
   ADR-010.

Each step's transaction first moves the checkpoint, and only succeeds while this worker still holds
the run's claim token and the run is `RUNNING`. It also renews the lease, so a long sync isn't taken
over while it is making progress. So:

- **Crash:** the lease runs out and another worker claims the run (ADR-010). It starts at the saved
  stage and link, not at the beginning.
- **Throttling or an outage:** the run is retried later with backoff, from the same page.
- **A stale worker:** a worker whose lease ran out can't save a page, even while the new worker is
  still working. Its transaction stops at the claim check and changes nothing.
- **Disconnect:** each page also checks that the connection is still live, so a disconnected tenant
  stops at the next page rather than at the end.

Repeated data is stored once: users are unique per run by object ID, and assignments per run, user,
license and source. A user that Graph lists twice while the directory changes is still stored once.
Counts are taken from the stored rows when the run finishes, so a repeated page can't inflate them.

### Following Microsoft's page links safely

`@odata.nextLink` comes from the response body. Unyzo follows it only when it starts with
`https://graph.microsoft.com/v1.0/users?`. Anything else fails the run with `INVALID_RESPONSE`,
because following it would send Unyzo's access token to an address Microsoft didn't choose. A link is
checked before it is saved, and again before it is used. A run also stops after 1,000 pages (about a
million users), so a link that never ends can't loop forever.

### What is stored

| Table                 | Key                                       | Holds                                                                                                |
| --------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `provider_users`      | run, object ID                            | User principal name and display name (for display only), and whether the account is enabled          |
| `license_assignments` | run, user, license, group (null = direct) | State, error code and turned-off service plans. A license held directly and from a group is two rows |

- **Direct or inherited:** taken from `licenseAssignmentStates.assignedByGroup`. A license listed
  only in `assignedLicenses` is recorded as direct with no state.
- **Group IDs only:** group names need another permission (plan D3).
- **IDs:** Microsoft IDs are checked as plain GUIDs, not RFC 4122 versions, and stored in lower case.
- **Row-level security:** both tables are tenant-scoped and forced, like `tenant_skus`. The worker
  role can't read them. Composite foreign keys keep each assignment in its own organization's run.
- **Partial runs:** a run that fails part-way keeps its rows, but they are never shown and never
  counted. The 30-day purge removes them with the run (ADR-010).

### The users list

`GET /v1/connections/{id}/users` returns users from the current snapshot, sorted by name, each with
their licenses and where each one comes from (`DIRECT` or `GROUP` with the group ID). It can filter to
one license with `skuId`. It uses keyset pagination. The cursor is the last user's object ID only, so
names don't end up in URLs, browser history or logs. If a newer sync has replaced the list since the
previous page, the cursor is refused with a message to start again.

## Consequences

- **Exactly-once pages, at-least-once requests:** a page can be fetched twice after a crash, but it is
  stored once.
- **Storage:** each run stores a full copy of users and assignments, roughly two rows per licensed
  user. Old runs are purged after 30 days (ADR-010). Storing only changes between runs is possible
  later, if storage needs it.
- **Live check still needed:** paging, field shapes and `licenseAssignmentStates` are confirmed only
  against Microsoft's documentation and the fake. The live session (plan slice 5) checks them
  against a real tenant.
