# ADR-027: Running approved license changes

- **Status:** Accepted for Phase 3 slice 5 (UNY-038). Decisions D39 to D42 confirmed by the owner on
  2026-11-28. Tested against the database and a fake Microsoft; **not yet against a real tenant**,
  which is slice 7.
- **Date:** 2026-11-29
- **PRD references:** Section 8 (`/v1/action-requests`), DO 12 and 29, DON'T 15, AT-013, AT-014,
  AT-015
- **Plan:** `docs/plans/phase-3-msp-and-actions.md`, section 11
- **Builds on:** ADR-011 (leases and resuming), ADR-020 (reviewing recommendations), ADR-026 (change
  requests)

## Decisions

### A person starts it (D39)

`POST /v1/license-changes/{id}/run` needs `license.action.execute`, which no grant carries. It's
refused when the approval has expired, or when a fresh actions-app token no longer carries the write
permission; the connection is then marked `REMOVED`, as in a dry run. Starting writes nothing: lines
that passed the dry run become `QUEUED`, refused ones `SKIPPED` (and their users are freed), and the
request becomes `RUNNING`.

### The worker, one user at a time per connection

`LicenseRunEngine` (in `@unyzo/inventory`) claims due lines with a lease, as syncs do (ADR-011): at
most one line per connection at a time, in order. Microsoft is called outside any transaction. Every
save happens in the request's tenant context, as the person who started the run, and only while the
line's claim holds, so a worker that lost its lease saves nothing.

For each line:

1. **Read the user now** (inventory app).
2. **Already shown?** No removed license held directly and the added one held directly: done, nothing
   written (AT-014). This covers a crash after a write, and a change someone made in Microsoft.
3. **Same as the dry run saw?** Compared license by license, including where each comes from. If not:
   failed, `CHANGED_SINCE_APPROVAL` (AT-013), or `UNEXPECTED_STATE` when an earlier attempt's write had
   no answer.
4. **Write once** (actions app): `run_step` is set to `WRITING` and committed first, then
   `assignLicense` adds and removes together. Refused (4xx): failed with Microsoft's error code,
   which is kept only if it looks like an identifier. Throttled: queued again, since nothing was
   applied. No answer, a timeout or a 5xx: queued again as `WRITING`, and the next attempt starts at
   step 1 (AT-015). `GraphClient.post` never repeats a call that may have been applied.
5. **Read back** (D41): done only when Microsoft shows the change; otherwise failed,
   `NOT_SHOWN_IN_MICROSOFT`.

After the last attempt (5), a line still unsettled fails with its last reason (`COULD_NOT_CHECK`,
`OUTCOME_UNKNOWN`, `THROTTLED`).

### Outcomes, retries and closing (D40)

A failed line doesn't stop the others. When none is left, the request becomes `COMPLETED`,
`PARTLY_DONE` or `FAILED`. A done user is freed; a failed one stays held, so nothing else changes them
meanwhile.

- **Retry failed users** (`license.action.execute`): only while the approval is unexpired; failed lines
  start again at step 1.
- **Close:** a `PARTLY_DONE` or `FAILED` request, freeing its users. It keeps its status, with who
  closed it.

### Recommendations and audit

When a line from a recommendation is done, the recommendation moves from `APPROVED` to `APPLIED` as
an ordinary review step by the person who started the run (ADR-020), with its status event and audit
entry. The customer's audit log records the run starting, each user changed or failed (with the
error code), retries, closing, and the run finishing.

### Configuration

The worker needs both apps: `MICROSOFT_INVENTORY_CLIENT_*` to read and `MICROSOFT_ACTIONS_CLIENT_*` to
write. Without both, started runs wait in the queue. The actions secret is in `WORKER_SECRETS` too
(ADR-023).

## Consequences

- **A swap is one call**, so it can't half-apply; an added license gets all its service plans.
- **A change made in Microsoft after approval is never written over.** The user's change fails and needs
  a new request.
- **Throughput is one user at a time per tenant.** Fine for 50 users per request (D38); it keeps
  Microsoft's throttling rare.
- **Not covered by the fake Microsoft:** Microsoft's real error codes and timing. Slice 7 checks them
  in a tenant that allows changes.
