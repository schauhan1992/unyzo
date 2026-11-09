# PRD Amendment 001: Universal Migration Studio

- **Status:** Approved by the owner on 2026-11-09, as written.
- **Date:** 2026-11-09
- **Amends:** Unyzo Master PRD & Claude Engineering Playbook v1.0, sections 1, 2.1, 4, 5, 8, 10 and 11
- **Source:** three owner instructions of 2026-11-09: migration architecture, the assessment and
  verification engine, and the universal Migration Studio amendment
- **Detail:** ADR-017 (architecture), ADR-018 (module entitlements), ADR-019 (assessment and
  validation), and `docs/plans/migration-studio-plan.md` (schema, interfaces, routes, backlog, tests)

Where this amendment and the PRD differ, this amendment wins. Everything else in the PRD stands.

## Section 1: Decisions and boundaries

**Added:**

- **One platform.** Unyzo stays one SaaS platform with one sign-in, one organization and tenancy model,
  one permission system, one billing system and one audit log. Migration Studio is a module of it, not
  a separate product. No customer database, authentication or billing is duplicated.
- **Purchasable modules.** Businesses and MSPs can buy Migration Studio and license optimization
  separately (ADR-018).
- **Provider-neutral migration.** Migration Studio is a universal, multi-tenant migration platform. No
  part of it is specific to one direction, such as Google to Microsoft.
- **No promises beyond verified capability.** Unyzo never promises a complete tenant migration. Each
  workload on each route is offered only once it is verified.

## Section 2.1: Product modules

**Migration Studio** (replaces the row):

| Module           | MVP and target behavior                                                                                                                                                                   | Phase      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| Migration Studio | Provider-neutral routes, an engine capability registry, assessment (sizing, capacity, readiness), mapping, preflight, approvals, batches, monitoring, delta sync, validation and sign-off | P4 onwards |

**Routes Migration Studio is designed for** (each built only after verification, ADR-017):

1. Microsoft 365 to Microsoft 365
2. Google Workspace to Microsoft 365
3. Microsoft 365 to Google Workspace
4. Google Workspace to Google Workspace
5. Zoho Mail to Microsoft 365
6. Zoho Mail to Google Workspace
7. Microsoft 365 to Zoho Mail
8. Google Workspace to Zoho Mail
9. Zoho Mail to Zoho Mail
10. Generic IMAP to Microsoft 365
11. Generic IMAP to Google Workspace
12. Exchange on-premises to Microsoft 365 or Google Workspace
13. PST, MBOX and EML imports
14. Local file servers to cloud storage
15. Future cloud-to-cloud routes and consolidating several sources into one destination

## Section 4: Architecture

**Added to 4.1 (layout):** `apps/migration-workers` (a separately deployed and scaled worker),
`packages/migration-core`, `packages/migration-assessment`, `packages/migration-execution`,
`packages/migration-validation`, `packages/engine-registry`, `packages/entitlements`,
`packages/secrets`, and one package per adapter. Details in ADR-017.

**Added to 4.2 (technical rules):**

- **Migration processing is isolated.** It uses its own queues, workers, database role and durable job
  state. No migration step runs inside an API request, and migration load must not slow the rest of
  Unyzo.
- **Four kinds of component are kept separate:** source adapters, destination adapters, workload
  transformations and execution engines.
- **Every engine is declared in the capability registry:** routes, workloads, permissions, licensing,
  limitations, whether it can be automated, and cost. **A native migration tool is never assumed to
  have a public automation API.** When it doesn't, the registry says so and the route offers guided
  manual steps, not fake automation.
- **IMAP moves email only.** It is never assumed to carry contacts, calendars or settings.
- **Three ways to execute:** native provider mechanisms, licensed third-party engines, and later a
  local agent, behind the same interfaces. No proprietary mailbox or file transfer engine is built at
  first.

## Section 5: Database

**Replaces the migration part of "Migrations, automation, billing"** with the schema in
`docs/plans/migration-studio-plan.md`, section 3:

- **Projects:** migration projects, with any number of sources and destinations, and endpoints.
- **Objects:** workloads, objects and mappings.
- **Assessment:** assessments, with append-only evidence.
- **Execution:** batches, the job queue and job events.
- **Results:** validations and reconciliation results.
- **Sign-off and cutover:** approvals, exception acknowledgements, and cutover actions.
- **Registry and agents:** the engine registry and, later, agents.
- **Billing:** usage meters, plus plans and entitlements (ADR-018).

## Section 8: Hybrid Migration Studio

**Replaces 8 and the adapter interface** with ADR-017, ADR-019 and the interfaces in
`docs/plans/migration-studio-plan.md`, section 4: source adapter, destination adapter, workload
transformation, execution engine, source assessor, destination assessor, size model and validator.

**Added to 8.2 (non-negotiables):**

- **Separate authorization** for source and destination, each checked against its own tenant identity.
- **No credentials in plain text.** Customer message content is processed only when a workload strictly
  needs it, and never stored by Unyzo by default.
- **Protection against failure:** duplicate imports, job retries, partial failures, revoked access,
  throttling and data corruption are all handled through idempotency keys, checkpoints,
  reconciliation before any retry, and verification.
- **Explicit customer approval** before changing DNS, deleting source content, or any other
  destructive cutover step. Unyzo never does these by default.
- **Evidence of every outcome:** what was migrated, skipped, failed and not supported is kept for every
  object.
- **Several sources and destinations:** multiple source tenants, multiple destinations, migrating
  selected users, and cutovers in phases.
- **Assessment and validation (ADR-019).**
  - **Before:** sizes are estimated as ranges, never assuming source size equals destination size,
    and destination capacity is checked with headroom. Each object is classified Ready, Warning,
    Blocked or Unknown, with evidence and how to fix it. Assessments expire and must be redone, and
    blocked objects can't run in production.
  - **After:** every object is reconciled, and changes made since the assessment are verified.
    **A provider's "completed" is never treated as verified**, and unresolved exceptions need the
    customer's acknowledgement before sign-off.
- **Future desktop agent.** It connects outbound only and enrolls each device, for PST files, file
  servers, on-premises Exchange and restricted networks. It is designed for, not built at first.

## Section 10: Backlog

**Phase 3 gains the shared foundation Migration Studio needs:**

- module entitlements (UNY-039, extended by ADR-018)
- Key Vault (UNY-007, brought forward from Phase 0)
- a permission list per capability

**Phase 4 is replaced** by the phased migration backlog in `docs/plans/migration-studio-plan.md`,
section 6:

- **4a:** the provider-neutral domain, registry, assessment engine, mock adapters and tests.
- **4b:** Microsoft to Microsoft.
- **4c:** Google to Microsoft.
- **4d:** IMAP to Microsoft.
- **5 and later:** Zoho, then the other routes, each only after verification.

**Phase 5's UNY-059** ("Google adapter design") moves into 4c.

## Section 11: Acceptance tests

**Added:** every route must pass the route acceptance suite (M-AT-01 to M-AT-10) in
`docs/plans/migration-studio-plan.md`, section 7, before it is offered to customers.
