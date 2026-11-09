# ADR-019: Migration assessment and validation

- **Status:** Accepted: approved by the owner on 2026-11-09, as written. Nothing is built.
- **Date:** 2026-11-09
- **PRD references:** Amendment 001, section 8; PRD 5.1 and 8.2
- **Related:** ADR-017, `docs/plans/migration-studio-plan.md`, sections 3, 4 and 7

## Decisions

### Three separate modules, one shared model

| Module              | Package                | Job kind            | Purpose                                                                  |
| ------------------- | ---------------------- | ------------------- | ------------------------------------------------------------------------ |
| Assessment (before) | `migration-assessment` | `ASSESSMENT`        | Discover, size, estimate, check capacity, find problems, classify        |
| Execution           | `migration-execution`  | `TRANSFER`, `DELTA` | Move data through an engine (ADR-017)                                    |
| Validation (after)  | `migration-validation` | `VALIDATION`        | Reconcile, verify changes since the assessment, report, collect sign-off |

All share `migration-core`. Provider-specific checks live in adapters behind the interfaces in the
plan's section 4. No module contains logic for one direction only.

### Assessment

- **Scope:** **quick** reads provider statistics only. **Deep** walks items, reading metadata such as
  sizes, folders and headers, and is resumable from checkpoints and rate-limited. Bodies are read only
  if an adapter declares that a check needs them.
- **Source:** objects, item and folder counts, size as the provider reports it, largest item, oversized
  items, unsupported content, and exclusions. Each figure records how and when it was measured.
- **Destination:** whether each account exists, its provisioning, license, quota, used and free space,
  and its archive.
- **Size estimate:** a range from a size model for each pair of source and destination provider, with
  the factors behind it. **A source's reported size is never taken as the destination's size**: for
  example, Gmail storage doesn't equal the resulting Exchange Online mailbox size. Capacity is
  checked against the high estimate plus configurable headroom (default 20%).
- **Findings:** each finding has:
  - a code, such as `PERMISSION_MISSING`, `MAPPING_INVALID`, `DESTINATION_UNLICENSED`,
    `DESTINATION_CAPACITY` or `ITEM_TOO_LARGE`
  - a severity: blocker, warning or info
  - the evidence, and how to fix it
- **Classification:** `READY`, `WARNING`, `BLOCKED` or `UNKNOWN`. Unknown means evidence is missing,
  never "probably fine".
- **Immutability:** assessments and their evidence are append-only, enforced by a database trigger as
  for the audit log, and each run's evidence is hashed.
- **Staleness:** an assessment expires after a configurable time, and immediately when its mapping,
  permissions or endpoints change. Expired means it must be redone.
- **Execution gate:** a production transfer of an object is refused unless it has a fresh assessment
  with no `BLOCKED` result. The gate is checked in the transaction that queues the job.

### Validation

- **Reconciliation:** for every eligible source object, the result is one of `MIGRATED`, `SKIPPED`
  (with a reason), `FAILED`, `NOT_SUPPORTED` (from the registry) or `MISSING` (unaccounted for). They
  must add up to the eligible total.
- **Item checks:** where the adapter can identify items (for example by Message-ID), missing messages,
  folders, attachments and supported metadata are listed per object.
- **Changes since the assessment:** provider change tokens are used to verify what changed after the
  assessment arrived.
- **Statuses:**
  - `TRANSFER_COMPLETED` comes from the engine. **It is never treated as verified.**
  - `VERIFIED` means reconciliation passed.
  - `VERIFIED_WITH_EXCEPTIONS` means it didn't fully pass. Each unresolved exception must be
    acknowledged by a named customer user, audited and unchangeable, before `SIGNED_OFF`.
- **Reports:** per user and per project, as screens and CSV exports.
- **Billing:** usage is metered only from validated outcomes (ADR-018).

## Consequences

- **Deep scans cost time and provider quota,** so they are optional and resumable.
- **Size ranges are wide until a provider pair is calibrated** against real migrations. Their factors
  are recorded and versioned with the registry.
