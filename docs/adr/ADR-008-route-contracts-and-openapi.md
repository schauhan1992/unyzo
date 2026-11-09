# ADR-008: Route contracts and OpenAPI

- **Status:** Accepted
- **Date:** 2026-11-09
- **PRD references:** Section 4 (OpenAPI generated and validated), 9 (API contract principles), 11.2
  (OpenAPI definitions and drift checks)

## Context

The PRD requires generated OpenAPI definitions, with a CI check that fails when they drift from the
code. The API validates input with Zod and uses explicit `@Inject`, so it emits no decorator type
metadata. `@nestjs/swagger` relies on that metadata and on DTO classes, so it would need a second,
parallel description of every route.

## Decision

### One contract per route

`packages/contracts` defines each route once: method, path, inputs, response, success status, access
rule and any extra errors. Everything else reads from that definition:

| Consumer         | What it takes from the contract                                                    |
| ---------------- | ---------------------------------------------------------------------------------- |
| Controllers      | `@Contract(route)` registers the path, method and status, and sets the access rule |
| Access guard     | The access rule. A handler with no contract is still denied (ADR-003)              |
| Input validation | The same Zod schemas, through `ZodPipe`                                            |
| OpenAPI document | Generated from the contracts by `pnpm openapi:generate`                            |

Because the path, method and access rule come from one object, the running API and the document
cannot disagree on them.

### Three drift checks

1. **The committed document is current:** CI runs `pnpm openapi:check`, which fails if
   `docs/api/openapi.json` differs from a fresh generation.
2. **Every route has exactly one contract:** a test inspects every controller and fails if a route
   has no contract, a contract is unused, or a path differs.
3. **Responses match their contract:** outside production, an interceptor checks every response. A
   mismatch, including an unexpected extra field, becomes a 500 and is logged with field paths only.
   Every existing integration test therefore also checks the API's real responses against the
   document. Production skips this check to avoid its cost.

### Response schemas are strict

An extra field in a response fails the check. This catches accidental exposure, such as a database
column added to a query, before it reaches a client.

## Consequences

- **New routes must add a contract first:** this is enforced by tests, not left to review.
- **Development-only routes are documented** and marked as such, because the document is generated
  from every contract.
- **Error responses are checked by tests** rather than by the interceptor, since exceptions bypass it.
  They share one documented `Error` schema.
- **Not covered yet:** the web app does not use generated client types, and the document is not run
  through a full OpenAPI validator. Adding one would mean a new dependency, which needs an assessment
  first (PRD DON'T 22).
