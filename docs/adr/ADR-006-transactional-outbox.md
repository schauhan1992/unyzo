# ADR-006: Transactional outbox

- **Status:** Accepted for UNY-008
- **Date:** 2026-11-09
- **PRD references:** Sections 4.2, 11 (AT-014, AT-015, AT-020, AT-024), DO 12, DO 13, DON'T 14, DON'T 15

## Context

Follow-up work, such as starting a sync after a connection is approved, must happen if and only if
the change that caused it committed. Sending a message after commit can lose it, and sending one
before commit can announce a change that rolled back. The PRD also says exactly-once processing must
never be assumed.

## Decision

### Recording events

`enqueueOutboxEvent` inserts into `outbox_events` using the caller's own transaction and tenant
context, so the event commits or rolls back with the change. Row-level security stops a request from
writing an event for another organization.

- **Duplicates:** an optional deduplication key is unique per organization and event type, as PRD
  5.1 asks for idempotency keys.
- **Payloads:** these carry identifiers only. Handlers re-read current data rather than trusting a
  snapshot.

### Delivering events

A separate worker process (`apps/workers`) runs the dispatcher.

1. **Claim:** it takes a batch using `FOR UPDATE SKIP LOCKED`, so several workers can run safely. Each
   claim gets a lease and a random claim token.
2. **Handle:** the handler runs in a transaction that also inserts the event ID into
   `outbox_deliveries`. If that row already exists, the effects already happened and the handler is
   skipped. This makes replays harmless.
3. **Mark:** the event is marked delivered only by the worker holding the current claim token, so a
   slow worker whose lease expired cannot overwrite a newer outcome.

This is at-least-once delivery, with effectively-once database effects. Effects outside the database,
such as Microsoft API calls, still need their own idempotency and must check provider state before
retrying (PRD DON'T 15). That responsibility belongs to each handler.

**Failures:**

- Retried with exponential backoff and jitter, from 2 seconds up to 15 minutes.
- Marked `DEAD` after 10 attempts, or straight away on a `PermanentEventError`, an unknown event type
  or a missing handler.
- Recorded errors store only an error name or code, never the message, which may contain personal
  data.

**Crashes:** a worker that dies mid-event leaves a lease that expires, after which another worker
takes the event.

### Least-privilege worker role

`unyzo_worker` can read the outbox and update only its delivery columns. A policy scoped to that role
lets it see every organization's events, without `BYPASSRLS` and without access to any other table.
Handlers do their real work through the normal application role, in the event's tenant context, so
row-level security still applies.

### No events are emitted yet

The first consumers are Phase 1 jobs (UNY-017). Emitting events nobody consumes would be scaffolding,
so the existing organization changes don't write any. The worker currently has an empty handler list.

## Consequences

- **Ordering:** not guaranteed, not even within one organization. Handlers must tolerate that.
- **Retention:** delivered events are purged after 7 days. Dead events are kept for investigation,
  but there is no screen or alert for them yet.
- **Message bus:** Azure Service Bus (PRD Section 4) is not used yet. When it arrives, the dispatcher
  publishes to it instead of calling handlers directly. The outbox table stays the source of truth.
- **Worker health:** the worker has no health endpoint or metrics yet.
