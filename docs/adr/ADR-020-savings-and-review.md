# ADR-020: Savings estimates and the review workflow

- **Status:** Accepted for Phase 2 slice 4 (UNY-027, UNY-028). Tested against a fake Microsoft built
  from the documentation, and clicked through locally. Not yet seen on a licensed tenant.
- **Date:** 2026-11-09
- **PRD references:** Sections 6.2, 7.1 (potential, realizable and verified savings), DO 17, DON'T 06,
  07 and 16, AT-012, AT-013 (in part)
- **Plan:** `docs/plans/phase-2-optimization.md`
- **Builds on:** ADR-015 (subscriptions, terms and prices), ADR-016 (the optimization engine)

## Decisions

### Savings are estimated once, when an assessment runs

Each assessment estimates its savings in the same transaction that writes its recommendations, from
the prices and terms in force on that day, and stores them in `savings_estimates`, one row per
recommendation. An assessment's figures never change afterwards: prices or terms entered later apply
to the next assessment. Each row keeps its `basis` (the products, licenses, prices with their dates,
and terms used), so every amount can be explained later.

### Three figures, two of them in Phase 2

| Figure     | Meaning                                                   | Phase 2                                        |
| ---------- | --------------------------------------------------------- | ---------------------------------------------- |
| Potential  | Licenses concerned × the price in force on the run's date | Null when nothing involved has a price         |
| Realizable | What the contract terms allow to be saved, and from when  | Null when the terms aren't known, or no saving |
| Verified   | What actually came off a bill                             | Never shown: it needs real bills (DON'T 06)    |

- **Licenses concerned:** an OPT-001 product's spare seats; each product an OPT-002 or OPT-003 user
  holds, once per product. OPT-004 frees no seat, so it's `NONE`. OPT-008 is missing evidence, not a
  saving, so it has no estimate.
- **No price, no money:** licenses without a price are counted (`unpricedLicenses`) and left out of
  every amount. Nothing is guessed.
- **When it can be realized,** from the terms of the product's billed subscriptions (trials and ended
  subscriptions cost nothing, so they don't count):
  - All monthly: `NOW`, from the next bill.
  - Any annual or three-year term: `AT_RENEWAL`, from the earliest term end. The end entered in Unyzo
    wins over Microsoft's next lifecycle date. A committed count can't be reduced mid-term (DON'T 07,
    AT-012), so nothing is ever claimed as an immediate saving under a commitment.
  - Terms not entered, an unknown end date, or no subscription data: `UNKNOWN`, with no realizable
    amount. The screen asks for the terms instead.

### Exact decimals throughout

Amounts are computed and summed in Postgres `numeric`, stored as `numeric(18, 4)`, and sent as decimal
strings. They never pass through a JavaScript number (DO 17, DON'T 16), and the screen formats them as
text.

### The review workflow

| Action         | From               | To        | Permission               |
| -------------- | ------------------ | --------- | ------------------------ |
| `review`       | New                | In review | `license.action.propose` |
| `approve`      | New, In review     | Approved  | `license.action.approve` |
| `reject`       | New, In review     | Rejected  | `license.action.approve` |
| `reopen`       | Approved, Rejected | In review | `license.action.propose` |
| `mark-applied` | Approved           | Done      | `license.action.propose` |

- **Deciding needs approval rights.** Owners can approve and reject. IT admins and license managers can
  start reviews, reopen, and record that an approved change was made.
- **Done is final.** It records that someone changed the license in Microsoft 365 themselves. Phase 2
  changes nothing there (license changes are Phase 3, UNY-038).
- **Rejecting needs a reason.** Notes are up to 1,000 characters.
- **Guarded against two reviewers at once:** each step sends the version it read. A stale version gets
  `409 VERSION_CONFLICT`, and a step that doesn't apply from the current status gets
  `409 INVALID_TRANSITION`. The row is locked (`FOR UPDATE`) while it changes.
- **Recorded twice:** every step adds a row to `recommendation_status_events` (append-only for the app)
  and an audit entry. The note stays in the event row; audit metadata only says whether there was one,
  so free text never spreads into the audit log.

## Consequences

- **Prices and terms have to be entered** for amounts to appear. Until then the screen shows seats and
  says what's missing.
- **Overlap between rules isn't removed.** The rules don't overlap today (OPT-002 is enabled users,
  OPT-003 disabled ones, OPT-004 frees nothing), so run totals are simple sums. A future rule that
  overlaps must account for it.
- **Reviews are per assessment.** A new assessment starts its recommendations at New. Carrying
  decisions forward between assessments is left for later.
- **To confirm on a licensed tenant:** real subscriptions, terms and prices giving the expected
  amounts.
