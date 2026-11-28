# ADR-025: The partner portfolio

- **Status:** Accepted for Phase 3 slice 3 (UNY-033, 034, 042). Decisions D31 to D34 confirmed by the
  owner on 2026-11-28. Tested against the database and API; not yet used by a real partner.
- **Date:** 2026-11-28
- **PRD references:** Sections 3 and 3.1 (the trust model), 9.1 (the partner's Portfolio screen),
  DON'T 01 and 03, AT-003, AT-004, AT-016
- **Plan:** `docs/plans/phase-3-msp-and-actions.md`, section 9
- **Builds on:** ADR-024 (partners and grants), ADR-020 and ADR-021 (savings and renewals)

## Decisions

### Each person's own portfolio (D31)

The portfolio holds the customers that granted **this person** access, never every customer of the
partner. A partner admin with no grants of their own sees relationships on the Partners page, and no
customer data. The routes need only a signed-in user: there is no organization header, because
the portfolio spans several customers and belongs to no single one.

### One customer at a time, through the grant

For each customer:

1. The person's live grants are listed as the user, as the access guard does.
2. A transaction opens in that customer's own context, carrying the grant.
3. Inside it the grant is checked again: still live, relationship active. Only then is anything read.

The guard and the portfolio share this code (`apps/api/src/http/grants.ts`), so they can't decide
differently. A grant revoked, expired or whose relationship ended between the two steps is skipped.

### Only what was granted (D32)

| Figure                                                                  | Needs               |
| ----------------------------------------------------------------------- | ------------------- |
| Connection health: status and last sync                                 | `connection.read`   |
| Licenses bought, assigned and spare                                     | `license.read`      |
| The latest assessment: date, sign-off, potential and realizable savings | `optimization.read` |
| Renewals in the next 90 days, and the nearest notice deadline           | `contract.read`     |

A figure not granted is `{ granted: false }` in the API and "Not granted" on screen and in the CSV:
never a zero, which would look like a fact. Savings exclude OPT-009's unconfirmed amounts, as on the
assessment's own page.

### Renewals across customers

The renewals pipeline (ADR-021) of every customer that granted `contract.read`, merged, soonest notice
deadline first, each row with its customer and currency. It reuses the same query
(`CommercialService.renewalsIn`) inside the grant's transaction.

### Exports, audited where the data lives (D33)

Two CSV files: the portfolio (one row per customer) and renewals across customers. Each is an export of
every included customer's data, so each of those customers' audit logs records
`partner.portfolio_exported`, through the grant. A customer whose figures weren't included, such as
renewals without `contract.read`, gets no entry.

### Size (D34)

Up to 200 customers per person, loaded together, one short transaction each. Paging can come if a
partner outgrows it.

## Consequences

- **A partner admin who wants the whole picture needs grants from each customer,** by design: data
  never flows from a relationship alone (ADR-002, ADR-024).
- **Loading is one transaction per customer.** It's fine at 200; a much larger partner would need
  paging or a background summary.
- **Opening a customer** from the portfolio uses the organization switcher, so the usual banner and
  checks apply.
