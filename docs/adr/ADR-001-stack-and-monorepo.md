# ADR-001: Stack and monorepo

- **Status:** Accepted for the Phase 0 first slice
- **Date:** 2026-11-07
- **PRD references:** Sections 4, 4.1, 4.2, 12 (DO 05, DO 30, DON'T 19, DON'T 22)

## Context

The repository started empty. The PRD fixes TypeScript, Next.js, a NestJS modular monolith and
PostgreSQL, and leaves the ORM, the identity provider and the CI system to an ADR.

## Decision

| Concern          | Choice                                                   | Why                                                                                                                                                                                                                                                                                                     |
| ---------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace        | pnpm workspaces, no extra build orchestrator             | Strict dependency isolation. Turborepo or Nx can be added when build times justify them.                                                                                                                                                                                                                |
| Language         | TypeScript 6.0, strict, ESM                              | TypeScript 7 exists, but `typescript-eslint` currently supports `<6.1.0`. Revisit when that range widens.                                                                                                                                                                                               |
| API              | NestJS 12 on Express                                     | PRD default. Explicit `@Inject` is used, so no decorator metadata emit is needed.                                                                                                                                                                                                                       |
| Runtime contract | Zod                                                      | One schema gives runtime validation and static types. Unknown fields are rejected.                                                                                                                                                                                                                      |
| Web              | Next.js 16 App Router                                    | PRD default. The session token stays in an httpOnly cookie, and the browser never calls the API directly.                                                                                                                                                                                               |
| Database         | PostgreSQL 17                                            | PRD default.                                                                                                                                                                                                                                                                                            |
| Migrations       | Hand-written numbered SQL and a small checksummed runner | RLS policies, triggers and composite FKs are the point of this schema and must be reviewable as SQL.                                                                                                                                                                                                    |
| Query layer      | Drizzle ORM, queries only                                | Runs on a caller-held `pg` client inside an explicit transaction, so tenant context stays visible. Selected over Prisma because Prisma's connection and transaction model makes per-transaction `set_config` less direct. A test fails if Drizzle's table definitions drift from the migrated database. |
| Tests            | Vitest, Supertest, real Postgres                         | RLS behaviour cannot be proved with mocks.                                                                                                                                                                                                                                                              |
| CI               | GitHub Actions                                           | PRD default. See the note on verification below.                                                                                                                                                                                                                                                        |

### Deliberately absent

No queue, Azure resources, Terraform or OpenAPI generation exist yet. They arrive with the stories
that need them (UNY-007, UNY-017), rather than as empty scaffolding. The monorepo contains only the
folders with real content; the rest of the PRD 4.1 layout is created when first used.

## Consequences

- Workspace packages expose a `@unyzo/source` export condition. Tests and local tooling run from
  TypeScript source, while production runs compiled `dist` output.
- A second ORM-level schema exists next to the SQL migrations. The drift test is what keeps that safe.
- The identity provider remains open. `AuthProvider` isolates that choice (see ADR-003), and the
  provider must be chosen before beta.

## Dependency assessment (PRD DON'T 22)

Direct runtime dependencies only. Licences were read from the installed packages with
`pnpm licenses list`. This is a first-pass review, not a formal supply-chain audit.

| Package                                 | Purpose                 | Licence              | Notes                             |
| --------------------------------------- | ----------------------- | -------------------- | --------------------------------- |
| `@nestjs/*`, `reflect-metadata`, `rxjs` | API framework           | MIT, MIT, Apache-2.0 | PRD-mandated framework            |
| `next`, `react`, `react-dom`            | Web framework           | MIT                  | PRD-mandated framework            |
| `drizzle-orm`                           | Typed queries           | Apache-2.0           | Pre-1.0: pin through the lockfile |
| `pg`                                    | Postgres driver         | MIT                  | Long-established driver           |
| `jose`                                  | JWT and JWKS validation | MIT                  | No native dependencies            |
| `zod`                                   | Runtime validation      | MIT                  | No dependencies                   |
