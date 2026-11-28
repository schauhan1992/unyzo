# Unyzo

Microsoft 365 license visibility, optimization and migration orchestration for businesses and managed
service providers.

**Status: Phase 0, in progress.** This covers organizations, members, tenant isolation, authorization,
audit basics, Microsoft Entra sign-in, feature flags and the outbox. Nothing reads Microsoft 365 data
yet. See
[Known gaps](#known-gaps).

## Requirements

- Node.js 24 or later, with Corepack (included with Node)
- Docker, for local PostgreSQL

## Setup

Enable pnpm once for your user. If `corepack enable` reports a permissions error on Windows, add
`--install-directory "$APPDATA/npm"`, and create that folder first if it doesn't exist.

```bash
corepack enable pnpm
```

```bash
cp .env.example .env
```

```bash
pnpm install
```

```bash
pnpm db:up
```

```bash
pnpm db:bootstrap
```

```bash
pnpm db:migrate
```

```bash
pnpm db:seed
```

## Run locally

Run each of these in its own terminal, then open <http://127.0.0.1:3100>. The sign-in page lists
synthetic demo users.

```bash
pnpm dev:api
```

```bash
pnpm dev:web
```

The outbox worker is optional locally, because nothing emits events yet:

```bash
pnpm dev:workers
```

If your `.env` predates the worker, copy `UNYZO_WORKER_DB_PASSWORD` and `DATABASE_WORKER_URL` from
`.env.example`, then run `pnpm db:bootstrap` again to create the worker role.

| Demo user | Shows                                                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Asha      | Owner of Acme: full organization view                                                                                          |
| Ravi      | Read-only auditor at Acme: can read the audit log, cannot manage members                                                       |
| Nia       | Owner of Northwind: sees nothing from Acme                                                                                     |
| Tej       | Technician at Bluebridge MSP: no audit access, and no access to Acme even though Bluebridge has an active relationship with it |
| Priya     | Unyzo platform admin: can manage feature flags, but sees no customer data                                                      |

## Checks

| Command                 | What it does                                            |
| ----------------------- | ------------------------------------------------------- |
| `pnpm format:check`     | Prettier                                                |
| `pnpm lint`             | ESLint with strict TypeScript rules                     |
| `pnpm typecheck`        | TypeScript for all projects                             |
| `pnpm build`            | Production build of the API, packages and web app       |
| `pnpm test`             | All tests. Needs `pnpm db:up`                           |
| `pnpm test:unit`        | Tests that need no database                             |
| `pnpm test:integration` | API, row-level security and pooled-connection tests     |
| `pnpm test:coverage`    | All tests, with a report in `coverage/`                 |
| `pnpm openapi:generate` | Regenerate `docs/api/openapi.json` after a route change |
| `pnpm openapi:check`    | Fail if `docs/api/openapi.json` is out of date          |

Integration tests drop and recreate a database named `unyzo_test`. They refuse to do this on a
non-local server. Your development database `unyzo` is not touched.

## Migrations

Migrations are hand-written SQL in `database/migrations`, numbered and forward-only.

- Add a new file for every change. The runner refuses to continue if an applied migration was edited.
- Every new table must have forced row-level security with policies, or be added deliberately to the
  allowlist in `tests/security/rls-policies.test.ts`. That test fails until you decide.
- Update `database/src/schema.ts` to match. A drift test compares it with the migrated database.

## Layout

```text
apps/api              NestJS API
apps/web              Next.js web app
apps/workers          Outbox worker
packages/authorization  Permission registry and role policies
packages/tenancy        Transaction-local tenant context
packages/auth           Microsoft Entra sign-in and local development tokens
packages/auditing       Audit event writers
packages/feature-flags  Flag list and evaluation
packages/outbox         Transactional outbox and dispatcher
packages/contracts      Route contracts and OpenAPI generation
database              SQL migrations, seeds and typed schema
tests                 Unit, integration and security tests
docs/adr              Architecture decisions
docs/api              Generated OpenAPI document
```

Start with [ADR-002](docs/adr/ADR-002-tenancy-and-rls.md) to understand how tenant isolation works.

## Known gaps

The following are not built yet:

- **Sign-in:** Microsoft Entra sign-in is built but **has not been tested against real Microsoft**, so
  UNY-003 stays open until the checks in the
  [setup runbook](docs/runbooks/entra-sign-in-setup.md) pass. Idle timeouts and a session list are also
  missing.
- **Infrastructure:** reading secrets from Azure Key Vault is built (ADR-023) but not yet deployed; Terraform and telemetry are not built.
- **Reliability:** idempotency keys on organization creation, and rate limiting. The outbox works but
  has no event types yet, no view or alert for dead events, and no worker health check.
- **Product controls:** invitations and registration. Feature flags work, but the platform audit log has no screen yet, and only `public_enrollment` gates anything today.
- **API contract:** the web app does not yet use generated client types, and the OpenAPI document is not checked by a full validator.
- **Microsoft 365 (Phase 1, slices 1–4):** connecting, disconnecting and reconnecting, license and user syncing, the dashboard, user search and filters, and CSV export work against a fake Microsoft only. Friendly product names and group names are not built yet.
- **Optimization (Phase 2):** slices 1 to 5 (user activity, subscriptions, contract terms, the price book, assessments with rules OPT-001 to 009 (OPT-009 flags premium plans used only for mail, as a possible saving needing confirmation), savings estimates, the review workflow, renewals with recorded decisions, and a signed-off assessment report with CSV export) are built against a fake Microsoft. Verified savings and a server-made PDF are not built yet, and the live check on a licensed tenant (slice 6) is deferred to the first pilot.
- **Partner access (Phase 3 slices 2 and 3, ADR-024 and ADR-025):** customers invite partners with a code, approve them,
  and grant named staff read and propose permissions for up to a year, revocable at once. The
  portfolio (ADR-025) shows each partner staff member the customers that granted them access, with
  renewals across them and CSV exports. Billing is not built yet.
- **License changes (Phase 3 slices 4 and 5, ADR-026 and ADR-027):** customers allow changes through
  a separate actions app; requests from approved recommendations or by hand are dry-run against
  Microsoft and approved by someone else, for 14 days. An IT admin runs an approved request: the
  worker changes each user once, reads it back, and never repeats a write blindly. **Tested against a
  fake Microsoft only**: the live check on a tenant that allows changes is slice 7.
- **Subscription reconciliation (Phase 3 slice 5b, ADR-028):** the Renewals page lists where
  Microsoft and Unyzo's terms, decisions and prices disagree, worked out each time it opens;
  owners mark each Resolved or Expected, and a mark lapses when the figures change.
- **Offboarding (ADR-029):** HR or IT asks, an owner approves; on the last day IT cuts off access
  (sign-in blocked and sessions ended, each checked in Microsoft); a checklist covers what only
  Exchange can do, and licenses come back through a license change once holds are confirmed. Tested
  against a fake Microsoft only. Onboarding is next.
