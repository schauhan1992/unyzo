# ADR-017: Migration Studio architecture

- **Status:** Accepted: approved by the owner on 2026-11-09, as written. Nothing is built.
- **Date:** 2026-11-09
- **PRD references:** Amendment 001; sections 2.1, 4.2, 5.1, 6.2, 8 and 8.2; DON'T 11 to 15 and 19
- **Related:** ADR-018 (module entitlements), ADR-019 (assessment and validation),
  `docs/plans/migration-studio-plan.md`

## Context

Migration Studio must move mail, files and later other workloads between Microsoft 365, Google
Workspace, Zoho Mail, generic IMAP, Exchange on-premises and local sources. It is part of the same
Unyzo platform, and has to stay safe when a provider throttles, revokes access, half-finishes or
retries.

## Decisions

### 1. One platform, one module

Migration Studio uses Unyzo's existing organizations, sign-in, permission system, partner grants
(Phase 3), audit log and billing. It adds tables and code, not systems. Customers buy it separately
from license optimization (ADR-018).

### 2. Planning in the API, execution in its own workers

| Where                                   | What                                                                                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/api`, the Migration Studio module | Projects, endpoints, mapping, starting assessments, preflight results, approvals, queuing jobs, reading progress. It returns job IDs, and never runs a job               |
| `apps/migration-workers` (new)          | Assessment, transfer, delta and validation jobs. A separate deployable, scaled on its own, with its own database role (`unyzo_migration_worker`) and connection-pool cap |
| `apps/workers` (exists)                 | Outbox and inventory sync. Unchanged                                                                                                                                     |

**The queue** is a set of Postgres tables, the pattern proven by the inventory sync (ADR-010, ADR-011):

- **Claiming:** jobs are claimed with `SKIP LOCKED`, a lease and a claim token. Many workers can run
  without two taking the same job.
- **Recovery:** a job whose worker dies is reclaimed when its lease runs out.
- **Retries:** with backoff, honoring `Retry-After`.
- **Checkpoints:** durable, written in the same transaction as each step.
- **Dead letters:** a job that keeps failing stops for a person to look at.

The queue sits behind an interface, so it could move to Azure Service Bus without changing adapters.
A message bus isn't added now (PRD DON'T 19).

Migration jobs mostly drive and poll external engines. Content never passes through Unyzo (PRD 5.1),
so the shared database carries metadata only.

### 3. Four kinds of component, kept apart

| Component                   | Responsibility                                                                                                  | Example                                     |
| --------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| **Source adapter**          | Authorizes against a source, discovers objects, reads what an engine needs, reports change tokens               | Microsoft 365, Google Workspace, Zoho, IMAP |
| **Destination adapter**     | Authorizes against a destination, discovers accounts and capacity, checks provisioning and licensing            | Microsoft 365, Google Workspace, Zoho       |
| **Workload transformation** | Maps one provider's model to another's, declaring what is lost or changed                                       | Gmail labels to Exchange folders            |
| **Execution engine**        | Moves the data, by a native mechanism, a third-party engine or a future agent, with checkpoints and idempotency | A native batch, a vendor's API              |

A **route** is a source adapter, a destination adapter, a workload, the transformations it needs, and
an execution engine. Routes are data in the capability registry, not code paths.

### 4. The engine capability registry

Every engine declares, per route and per workload:

| Field                            | Meaning                                                                                                                                         |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Route and workload               | Such as Google Workspace to Microsoft 365, mail                                                                                                 |
| What it carries                  | Mail, contacts, calendars, settings, files, permissions, and so on, each `SUPPORTED`, `PARTIAL` (with the gaps listed) or `NOT_SUPPORTED`       |
| Permissions                      | On each side, with their purpose                                                                                                                |
| Licensing                        | What either tenant needs, and any cost per user                                                                                                 |
| Limitations                      | Size limits, rates, unsupported items                                                                                                           |
| Automation                       | `API` (a public automation API exists and is verified), `SCRIPTED` (an admin runs a provided script), `MANUAL` (guided steps only) or `UNKNOWN` |
| Delta, pause, cutover and resume | Each declared, never assumed (PRD DON'T 12)                                                                                                     |
| Execution location               | `CLOUD` or `AGENT`                                                                                                                              |
| Verification                     | When, against which documentation, by whom, and the result. **A route is offered only once verified**                                           |

The registry is versioned, and each project records the version it used. Two rules are enforced by
the registry's design:

- **No assumed automation:** a native tool is never assumed to have a public automation API. Until
  verified, its automation is `UNKNOWN`, which offers nothing automated.
- **IMAP carries mail only:** an IMAP source always declares contacts, calendars and settings as
  `NOT_SUPPORTED`.

### 5. Reusable modules

These modules serve every route:

- discovery
- mailbox sizing
- destination capacity
- mapping
- preflight
- approvals
- batching
- monitoring
- delta synchronization
- validation

Provider specifics live only in adapters and transformations.

### 6. Projects, sources and destinations

A project can have several source tenants and several destinations (consolidation), migrate selected
users, and cut over in phases: by batch, by workload, by group. Each endpoint is authorized on its own,
with its own consent or credential, and its tenant identity is checked as in Phase 1's D2.

### 7. Safety

- **Credentials:** customer credentials and third-party engine keys are only ever references to Key
  Vault (UNY-007). Microsoft and Google access uses Unyzo's own app credentials where possible, as
  ADR-009 does.
- **Minimal access:** content is read only when a workload strictly needs it, and never stored by
  Unyzo by default.
- **Failure handling:**
  - Every external side effect carries an idempotency key.
  - A provider's state is reconciled before any retry (DON'T 15).
  - Checkpoints make work resumable.
  - Revoked access stops jobs safely, as AT-019 does.
  - Throttling is honored.
  - Integrity is checked by validation (ADR-019).
- **Approvals:** preflight is mandatory. Production cutover, DNS changes, and deleting or changing
  source content each need explicit, audited customer approval, and Unyzo never does them by default.
- **Evidence:** every object's outcome (migrated, skipped, failed, or not supported) is kept, and the
  evidence is append-only.

### 8. The future desktop agent

Not built at first. Designed for: an agent installed where the data is (PST files, file servers,
on-premises Exchange, restricted networks).

- It connects outbound only, and enrolls with a certificate per device.
- It pulls jobs from a narrow agent API, reports checkpoints, and sends data straight to the
  destination.
- It is just another execution engine, with `executionLocation: AGENT`.
- What exists now: the field in the registry, and room in the schema for an `agents` table.

### 9. Order

Built in the phases of `docs/plans/migration-studio-plan.md`, section 6:

1. The provider-neutral domain model, the registry, the assessment engine, mock adapters and their
   tests.
2. Microsoft to Microsoft, then Google to Microsoft, then IMAP to Microsoft.
3. Zoho and the other routes.

Before any provider-specific execution code is written, its current official documentation,
permissions, licensing, API capabilities and restrictions are verified and recorded in the registry.

## Consequences

- **Some routes may stay manual or scripted** where a provider has no automation API. The registry
  makes that visible instead of hiding it.
- **A verification step is always first** for each route, and adds time before any build.
- **Watch the shared database:** if migration metadata ever loads it noticeably, its tables can move
  to a separate database behind the same interfaces.
