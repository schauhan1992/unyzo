# Migration Studio plan: universal, provider-neutral migration

- **Status:** Approved by the owner on 2026-11-09, as written, including the recommendations for M1
  to M3. Nothing here is built, and no provider capability below is verified.
- **Date:** 2026-11-09
- **Implements:** PRD Amendment 001, ADR-017, ADR-018, ADR-019

## 1. What is built first

Per the owner's order:

1. The provider-neutral domain model, the engine capability registry, the assessment engine, mock
   adapters and their tests.
2. Microsoft 365 to Microsoft 365, then Google Workspace to Microsoft 365, then IMAP to Microsoft 365.
3. Zoho Mail, then the remaining routes.

**Before any provider-specific execution code,** the route's current official documentation,
permissions, licensing, API capabilities and restrictions are verified and recorded in the registry.
Nothing is assumed.

## 2. Routes

Every row is a design target, **not verified**. "Candidates" are mechanisms to check, not decisions.
Automation is `UNKNOWN` until a public, documented API is confirmed (ADR-017).

| #   | Route                                         | Workloads to assess                        | Candidate mechanisms to verify                                                                                              | Automation | Phase |
| --- | --------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ---------- | ----- |
| 1   | Microsoft 365 → Microsoft 365                 | Mail, archive, OneDrive, SharePoint, Teams | Exchange Online cross-tenant mailbox migration; Microsoft's cross-tenant OneDrive and SharePoint tools; third-party engines | UNKNOWN    | 4b    |
| 2   | Google Workspace → Microsoft 365              | Mail, calendar, contacts, Drive            | Exchange Online's Google Workspace migration; Microsoft Migration Manager for Drive; third-party                            | UNKNOWN    | 4c    |
| 3   | Microsoft 365 → Google Workspace              | Mail, calendar, contacts, OneDrive         | Google Workspace Migrate; Google's data migration service; third-party                                                      | UNKNOWN    | 5+    |
| 4   | Google Workspace → Google Workspace           | Mail, calendar, contacts, Drive            | Google Workspace Migrate; Google's data migration service; third-party                                                      | UNKNOWN    | 5+    |
| 5   | Zoho Mail → Microsoft 365                     | Mail (others to verify)                    | IMAP through route 10's mechanisms; Zoho's own export tools; third-party                                                    | UNKNOWN    | 5+    |
| 6   | Zoho Mail → Google Workspace                  | Mail (others to verify)                    | IMAP through route 11's mechanisms; third-party                                                                             | UNKNOWN    | 5+    |
| 7   | Microsoft 365 → Zoho Mail                     | Mail (others to verify)                    | Zoho's migration tools; third-party                                                                                         | UNKNOWN    | 5+    |
| 8   | Google Workspace → Zoho Mail                  | Mail (others to verify)                    | Zoho's migration tools; third-party                                                                                         | UNKNOWN    | 5+    |
| 9   | Zoho Mail → Zoho Mail                         | Mail (others to verify)                    | Zoho's migration tools; third-party                                                                                         | UNKNOWN    | 5+    |
| 10  | Generic IMAP → Microsoft 365                  | **Mail only**                              | Exchange Online IMAP migration; third-party                                                                                 | UNKNOWN    | 4d    |
| 11  | Generic IMAP → Google Workspace               | **Mail only**                              | Google's data migration service (IMAP); third-party                                                                         | UNKNOWN    | 5+    |
| 12  | Exchange on-premises → Microsoft 365 / Google | Mail, calendar, contacts                   | Exchange hybrid, cutover or staged migration; Google Workspace Migrate; the future agent                                    | UNKNOWN    | 5+    |
| 13  | PST, MBOX, EML imports                        | Mail                                       | Microsoft Purview import; Google's Outlook migration tool; the future agent                                                 | UNKNOWN    | Agent |
| 14  | Local file servers → cloud storage            | Files, permissions                         | Microsoft's migration agents; Google Drive uploads; the future agent                                                        | UNKNOWN    | Agent |
| 15  | Future cloud-to-cloud and consolidation       | As declared                                | As declared in the registry                                                                                                 | UNKNOWN    | Later |

IMAP routes (10, 11, and Zoho over IMAP) declare contacts, calendars and settings `NOT_SUPPORTED`.

## 3. Database schema (proposed, not a migration yet)

Every table has `organization_id`, composite foreign keys within the organization, and forced
row-level security, as in Phases 0 to 2. Evidence tables are append-only, by trigger.

| Table                                                                   | Purpose                                                                                                                                                                                            |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `engine_registry_versions`                                              | Platform-owned, versioned registry content: engines, routes, workload capability, permissions, licensing, limits, automation, cost, verification record. Not tenant data                           |
| `migration_projects`                                                    | Name, status, the registry version used, owner, created by                                                                                                                                         |
| `migration_endpoints`                                                   | Per project, each source and destination: provider, role (`SOURCE` or `DESTINATION`), external tenant, link to a connection or consent, Key Vault reference if any, verified identity              |
| `migration_workloads`                                                   | Per project: route, workload, chosen engine, status                                                                                                                                                |
| `migration_objects`                                                     | Discovered mailboxes, drives and sites per endpoint, with stable provider IDs                                                                                                                      |
| `migration_mappings`                                                    | Source object to destination object, with a version, and how it was matched (manual, by address, by rule)                                                                                          |
| `migration_assessments`                                                 | Append-only. Scope (`QUICK` or `DEEP`), adapter versions, permissions used, start, finish, expiry, evidence hash                                                                                   |
| `migration_assessment_objects`                                          | Append-only. Per object: measurements (with method and time), the size range, destination capacity, classification                                                                                 |
| `migration_findings`                                                    | Append-only. Code, severity, evidence, how to fix                                                                                                                                                  |
| `migration_batches`                                                     | Selected objects, the phase, and the cutover plan                                                                                                                                                  |
| `migration_jobs`                                                        | **The queue.** Kind (`ASSESSMENT`, `TRANSFER`, `DELTA`, `VALIDATION`), status, attempts, available-at, lease, claim token, checkpoint, idempotency key, external job reference, dead-letter reason |
| `migration_job_events`                                                  | Append-only progress and errors per job                                                                                                                                                            |
| `migration_validations`                                                 | Append-only. Per object: eligible, migrated, skipped (with reasons), failed, not supported, missing; changes since the assessment; status                                                          |
| `migration_exception_acknowledgements`                                  | Append-only. Which exception, acknowledged by whom, when, and why                                                                                                                                  |
| `migration_approvals`                                                   | Append-only. Preflight sign-off, production cutover, DNS change, any source-content change: who approved, when, exactly what                                                                       |
| `agents` (later)                                                        | Enrolled agents: certificate fingerprint, organization, last seen, capabilities                                                                                                                    |
| `saas_plans`, `saas_entitlements`, `saas_subscriptions`, `usage_meters` | ADR-018                                                                                                                                                                                            |

The migration worker gets its own role, `unyzo_migration_worker`, with access only to the job and event
tables it drives, as the inventory worker has today.

## 4. Interfaces (proposed TypeScript, in `packages/migration-core`)

```ts
type Provider =
  'MICROSOFT_365' | 'GOOGLE_WORKSPACE' | 'ZOHO_MAIL' | 'IMAP' | 'EXCHANGE_ONPREM' | 'FILE_SOURCE';
type Workload =
  'MAIL' | 'ARCHIVE' | 'CALENDAR' | 'CONTACTS' | 'SETTINGS' | 'FILES' | 'SITES' | 'TEAMS';
type Support = 'SUPPORTED' | 'PARTIAL' | 'NOT_SUPPORTED';
type Automation = 'API' | 'SCRIPTED' | 'MANUAL' | 'UNKNOWN';

interface EngineCapability {
  engineId: string;
  route: { source: Provider; destination: Provider };
  workload: Workload;
  carries: Record<string, { support: Support; gaps?: string[] }>; // mail, contacts, calendar, settings...
  permissions: { side: 'SOURCE' | 'DESTINATION'; permission: string; purpose: string }[];
  licensing: string[];
  limitations: string[];
  automation: Automation;
  supports: { delta: boolean; pause: boolean; resume: boolean; cutover: boolean };
  executionLocation: 'CLOUD' | 'AGENT';
  cost: { model: 'NONE' | 'PER_USER' | 'PER_GB' | 'OTHER'; note: string };
  verification: { verifiedAt: string; sources: string[]; by: string } | null; // null: never offered
}

interface SourceAdapter {
  provider: Provider;
  authorize(ctx: EndpointContext): Promise<AuthorizationResult>; // its own consent and identity check
  discover(ctx: EndpointContext, cursor?: string): Promise<Page<DiscoveredObject>>;
  changeToken(ctx: EndpointContext, object: ObjectRef): Promise<string | null>;
}

interface DestinationAdapter {
  provider: Provider;
  authorize(ctx: EndpointContext): Promise<AuthorizationResult>;
  discoverAccounts(ctx: EndpointContext, cursor?: string): Promise<Page<DestinationAccount>>;
  capacity(ctx: EndpointContext, account: ObjectRef): Promise<Capacity>; // provisioned, licensed, quota, used
}

interface SourceAssessor {
  quick(ctx: EndpointContext, object: ObjectRef): Promise<Measurement>; // provider statistics only
  deep(ctx: EndpointContext, object: ObjectRef, checkpoint?: string): Promise<DeepScanStep>; // metadata, resumable
}

interface SizeModel {
  route: { source: Provider; destination: Provider };
  estimate(m: Measurement): {
    lowBytes: bigint;
    expectedBytes: bigint;
    highBytes: bigint;
    factors: string[];
  };
}

interface WorkloadTransformation {
  route: { source: Provider; destination: Provider };
  workload: Workload;
  describe(): { changes: string[]; losses: string[] }; // such as labels becoming folders
}

interface ExecutionEngine {
  capability: EngineCapability[];
  preflight(job: JobContext): Promise<Finding[]>;
  start(job: JobContext, idempotencyKey: string): Promise<ExternalJobRef>; // safe to repeat with the same key
  status(ref: ExternalJobRef): Promise<EngineStatus>;
  reconcile(ref: ExternalJobRef): Promise<EngineStatus>; // before any retry (DON'T 15)
  delta?(job: JobContext, since: string, idempotencyKey: string): Promise<ExternalJobRef>;
  pause?(ref: ExternalJobRef): Promise<void>;
  cancel?(ref: ExternalJobRef): Promise<void>;
}

interface Validator {
  route: { source: Provider; destination: Provider };
  workload: Workload;
  sourceManifest(ctx: EndpointContext, object: ObjectRef): Promise<Manifest>;
  destinationManifest(ctx: EndpointContext, object: ObjectRef): Promise<Manifest>;
  compare(source: Manifest, destination: Manifest): Reconciliation; // migrated, skipped, failed, not supported, missing
  supportedMetadata(): string[];
}
```

Optional methods exist only when the registry declares support. The orchestration never calls a
method an engine doesn't declare.

## 5. Repository changes and dependencies

| Change                                                                                   | When    | Depends on                                     |
| ---------------------------------------------------------------------------------------- | ------- | ---------------------------------------------- |
| `packages/entitlements` and the guard check (ADR-018)                                    | Phase 3 | Plans and billing (UNY-039, UNY-040)           |
| `packages/secrets` (Key Vault, UNY-007)                                                  | Phase 3 | Azure Key Vault and a managed identity         |
| A permission list per capability in `packages/microsoft-graph`                           | Phase 3 | Nothing. Internal refactor, behavior unchanged |
| `packages/migration-core`, `-assessment`, `-execution`, `-validation`, `engine-registry` | 4a      | Phase 3's entitlements and secrets             |
| `apps/migration-workers` and its database role                                           | 4a      | migration-core                                 |
| Mock adapters (`tests/support/fake-*`)                                                   | 4a      | migration-core                                 |
| `packages/adapter-microsoft-365`                                                         | 4b      | Route 1 verified                               |
| `packages/adapter-google-workspace`                                                      | 4c      | Route 2 verified                               |
| `packages/adapter-imap`                                                                  | 4d      | Route 10 verified                              |
| `packages/adapter-zoho-mail` and others                                                  | 5+      | Each route verified                            |

**Conflicts with existing code** (no working module is rewritten):

1. **`provider_connections` allows only Microsoft 365, as a read-only inventory.** Migration endpoints
   get their own consent and their own app registration for write access, linked to a connection where
   one exists. Inventory stays read-only.
2. **Microsoft permissions are hard-coded for inventory.** They move to a permission list per
   capability.
3. **The access guard has no purchased-module check.** It gains one (ADR-018).
4. **Key Vault was deferred.** It becomes a prerequisite.
5. **The existing worker's database role** isn't reused for migration.

## 6. Phased backlog

Replaces PRD Phase 4 (UNY-043 to UNY-054) and moves UNY-059 into 4c.

**Phase 3 additions (shared foundation):** M-001 module entitlements; M-002 Key Vault; M-003 a
permission list per capability.

| Phase | Stories                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Exit                                                                                          |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| 4a    | M-010 domain model and schema; M-011 engine capability registry and verification records; M-012 projects and endpoints with separate authorization; M-013 migration workers and the job queue; M-014 discovery and mapping; M-015 assessment engine (quick and deep, size models, capacity, classification, staleness, the execution gate); M-016 preflight and approvals; M-017 validation framework and sign-off; M-018 mock adapters for every interface; M-019 route acceptance suite run against the mocks | Every module works end to end against mock adapters, and the acceptance suite passes on mocks |
| 4b    | M-020 verify route 1; M-021 Microsoft 365 source and destination adapters; M-022 a Microsoft-to-Microsoft execution engine for one workload; M-023 its validator; M-024 a pilot with real tenants                                                                                                                                                                                                                                                                                                               | Route 1 (one workload) passes the acceptance suite live                                       |
| 4c    | M-030 verify route 2; M-031 Google Workspace source adapter; M-032 Google-to-Microsoft engine and transformation; M-033 its size model and validator                                                                                                                                                                                                                                                                                                                                                            | Route 2 passes the acceptance suite                                                           |
| 4d    | M-040 verify route 10; M-041 IMAP source adapter (mail only); M-042 IMAP-to-Microsoft engine and validator                                                                                                                                                                                                                                                                                                                                                                                                      | Route 10 passes the acceptance suite                                                          |
| 5+    | Zoho routes, then routes 3, 4, 6 to 9, 11 and 12, one at a time, each verified first; usage metering (UNY-054)                                                                                                                                                                                                                                                                                                                                                                                                  | Each route passes the acceptance suite before it is offered                                   |
| Agent | Desktop agent: enrollment, job API, PST, MBOX and EML, file servers, on-premises Exchange (routes 12 to 14)                                                                                                                                                                                                                                                                                                                                                                                                     | As above                                                                                      |

## 7. Route acceptance suite

Every route, and every workload on it, must pass all of these before it is offered:

| ID      | Test                             | Proves                                                                                                                                      |
| ------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| M-AT-01 | Authentication and authorization | Each side is authorized separately, checked against its own tenant identity, and refused when consent is missing or revoked                 |
| M-AT-02 | Source and target discovery      | Objects and accounts are found, paged and resumable, and stay stable across runs                                                            |
| M-AT-03 | Size and capacity                | Sizes are ranges, never source equals destination; capacity with headroom; a destination too small is blocked                               |
| M-AT-04 | Identity mapping                 | Mappings are valid, unique and versioned; a wrong or duplicate mapping is blocked                                                           |
| M-AT-05 | Unsupported data                 | Everything the registry marks partial or not supported is reported per object, before migrating                                             |
| M-AT-06 | Preflight                        | Each finding is detected, blocked objects can't run in production, and expired assessments need redoing                                     |
| M-AT-07 | Checkpoint, retry, idempotency   | A crash resumes from its checkpoint; a retry after an unknown outcome reconciles first; a repeated start imports nothing twice              |
| M-AT-08 | Post-migration reconciliation    | The buckets add up; missing items are found; the engine's "completed" alone never means verified; changes since the assessment are verified |
| M-AT-09 | Cross-tenant isolation           | No project, endpoint, assessment, job or report is visible or usable across organizations or partner grants                                 |
| M-AT-10 | Sign-off and audit               | Exceptions need acknowledgement before sign-off; every approval, cutover and destructive change is approved and audited                     |

Plus, for every route, unit tests of its rules, integration tests against its mock and then its real
adapter, security tests, and failure-recovery tests (revoked access, throttling, partial failure,
corrupted data).

## 8. Decisions for the owner

| #   | Decision                                               | Recommendation                                                                                                                                                   |
| --- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | When does migration work start?                        | **After Phase 2 and Phase 3's shared foundation,** as the PRD orders. Assessment (4a) is read-only, so it could also ship on its own as a "readiness assessment" |
| M2  | Where does the job queue live?                         | **Postgres tables, behind an interface** (ADR-017). A message bus only if load requires it                                                                       |
| M3  | Does an MSP use the customer's entitlement or its own? | **Decide in Phase 3,** with partner grants                                                                                                                       |
