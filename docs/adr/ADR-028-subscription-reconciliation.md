# ADR-028: Subscription reconciliation

- **Status:** Accepted for Phase 3 slice 5b (UNY-035). Decisions D43 to D46 confirmed by the owner on
  2026-11-29. Tested against the database; not yet against a real tenant's subscriptions.
- **Date:** 2026-11-29
- **PRD references:** UNY-035, DO 29 (nothing changes without a person), the renewals pipeline
- **Plan:** `docs/plans/phase-3-msp-and-actions.md`, section 12
- **Builds on:** ADR-015 (subscriptions), ADR-021 (terms, prices and renewal decisions), ADR-027
  (license changes that free seats)

## Decisions

### Read only, worked out when asked (D45)

`GET /v1/reconciliation` compares the latest complete sync of each live connection with Unyzo's
records, each time it's asked, in one query. Nothing is stored but people's marks, so it's never
stale. It never orders, cancels or changes seats.

### What it compares (D43)

| Check                      | Listed when                                                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `TERM_END_DIFFERS`         | The term end entered differs from Microsoft's next renewal date                                                              |
| `NO_TERMS`                 | A paid subscription (not a trial, enabled or in warning) has no terms                                                        |
| `REDUCTION_NOT_MADE`       | The decision is to reduce, Microsoft still shows more seats, and renewal is 30 days away or past                             |
| `CANCELLATION_NOT_MADE`    | The decision is to cancel, it's still enabled or in warning, and renewal is 30 days away or past                             |
| `SEATS_DONT_ADD_UP`        | A license's enabled and warning subscriptions don't total what Microsoft lists as bought (only when subscriptions were read) |
| `NEEDS_ATTENTION`          | A subscription is in warning, suspended or locked out, or a trial ends within 30 days                                        |
| `NO_PRICE`                 | A license with paid seats has no price in the organization's currency                                                        |
| `FREED_SEATS_STILL_BOUGHT` | Done removals from Unyzo's own completed runs this term, while seats of that license are unassigned                          |

"This term" starts at the license's latest renewal date less one term (a month, a year or three years
by its terms; a year without terms). The renewal date is the term end entered, otherwise Microsoft's.

Each item has a stable key (the check and the subscription or license) and the figures on both sides
as text.

### Marks (D44)

`PUT /v1/reconciliation/marks` marks an item Resolved or Expected with a note, or clears the mark.
The request carries the item's fingerprint, a SHA-256 of its check and figures; it's refused if the
figures changed since they were shown. A stored mark applies only while the fingerprint matches, so
when the figures change the item is open again, and nothing stays hidden by an old mark. Marks are
audited without their note, which stays in `reconciliation_marks`.

### Who (D46)

`contract.read` sees the list, including partner staff granted it; `renewal.manage`, which no grant
carries, marks items. Partner staff see freed seats only from requests made through their own
partner, as row-level security on requests applies (ADR-026), and can't mark, so this doesn't affect
the customer's marks.

## Consequences

- **No history:** past differences aren't kept (D45). The audit log keeps who marked what.
- **One query per page view.** Fine at the size of an organization's subscriptions; it runs within
  the request's tenant context.
- **The overview** shows how many items are open, for roles that can read contracts.
