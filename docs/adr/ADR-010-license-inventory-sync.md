# ADR-010: License inventory sync

- **Status:** Accepted for Phase 1 slice 2 (UNY-014, UNY-017, UNY-018). Tested against a fake
  Microsoft only.
- **Date:** 2026-11-09
- **PRD references:** Sections 4.2, 5.1, 6.2, 6.3, 11 (AT-004, AT-006, AT-007, AT-008, AT-019,
  AT-020), DO 13, DO 16
- **Plan:** `docs/plans/phase-1-microsoft-inventory.md`, section 3

## Decision

### The sync table is the queue

`sync_runs` holds every sync, and it is also the job queue. A run is created by:

- **Connecting:** in the same transaction as the connection itself
- **"Sync now":** from the API
- **The daily schedule:** run by the worker (plan D6)

A partial unique index allows **at most one queued or running sync per connection**. Asking again
while one is pending returns the existing run instead of starting another.

The outbox (ADR-006) is not used here. Nothing crosses a boundary that needs it: the run row is
already written in the same transaction as the change that caused it.

### Snapshots

Each run writes its own `tenant_skus` rows. A successful run then does all of this in **one**
transaction:

1. Marks the run complete, which is only possible while it still holds its claim token
2. Inserts the run's licenses
3. Points the connection at the run as its current snapshot

A failed, cancelled or stale run never changes the current snapshot. Readers always see the last
complete inventory with its timestamp, plus the latest failure, if any (PRD DO 16). Runs older than
30 days are purged, except the current one.

### Processing

- **Claiming:** the worker claims runs with `FOR UPDATE SKIP LOCKED` and a lease. A crashed worker's
  run is reclaimed once the lease expires (AT-020), and the claim token stops a stale worker from
  overwriting the result.
- **Graph calls:** Microsoft is called **outside** any database transaction. All tenant data is then
  written through the application role in the run's tenant context, so row-level security applies.

### Failure outcomes

| Microsoft says              | Run                                                   | Connection                                   |
| --------------------------- | ----------------------------------------------------- | -------------------------------------------- |
| Consent missing or removed  | `FAILED`, `NOT_CONSENTED`                             | `REVOKED`; no further syncs (AT-006, AT-019) |
| A permission is missing     | `FAILED`, `PERMISSION_MISSING`                        | `DEGRADED`                                   |
| Throttled or unavailable    | Retried with backoff, up to 5 attempts, then `FAILED` | Unchanged; the error is recorded             |
| Unyzo's credential rejected | `FAILED`, `MISCONFIGURED`                             | Unchanged; the error is recorded             |
| Unexpected response         | `FAILED`, `INVALID_RESPONSE`                          | Unchanged; the error is recorded             |
| Connection no longer active | `CANCELLED`                                           | Unchanged (AT-004)                           |

Graph's own throttling handling (ADR-009) runs inside each attempt, so run-level retries only cover
longer outages. A successful sync clears the error and returns a `DEGRADED` connection to `ACTIVE`.
Status changes are written to the organization's audit log, with no user as the actor.

### Least privilege

`unyzo_worker` gets exactly these extra rights:

- **`sync_runs`:** claim, retry, schedule and purge
- **`provider_connections`:** read-only, to find connections that are due for a sync

That second grant shows it every organization's tenant IDs and statuses, which are not secret, and
nothing else about them. The worker cannot read license data.

## Consequences

- **Available seats** are `enabled − consumed`. A negative value means more licenses are assigned
  than are active, and is shown as over-assigned rather than hidden.
- **Friendly product names** are not mapped yet. Licenses show Microsoft's SKU part number, such as
  `ENTERPRISEPREMIUM`.
- **"Sync now" is not rate-limited** beyond one pending run per connection. That is acceptable while
  each sync is a single Graph call, and should be revisited when users are added in slice 3.
