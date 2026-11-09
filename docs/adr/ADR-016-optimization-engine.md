# ADR-016: The optimization engine and its first rules

- **Status:** Accepted for Phase 2 slice 3 (UNY-024, UNY-025). Tested against a fake Microsoft built
  from the documentation. Not yet seen on a licensed tenant.
- **Date:** 2026-11-09
- **PRD references:** Sections 6.2, 7 (OPT-001 to OPT-004 and OPT-008), 7.1 (evidence object), DON'T
  06, 08, 09 and 10, AT-009, AT-010
- **Plan:** `docs/plans/phase-2-optimization.md`
- **Builds on:** ADR-011 (users and assignments), ADR-014 (activity), ADR-015 (subscriptions and
  prices)

## Decisions

### Deterministic rules over one snapshot

The engine (`@unyzo/optimization`) is a set of rules. Each rule is a query over one complete sync
snapshot that returns recommendations. There is no model, no scoring and no guessing, and nothing is
changed in Microsoft 365: people decide what to do (license changes are Phase 3, UNY-038).

| Rule    | Finds                                                          | Confidence                                                  | Risk   | Blocking reasons                                                              |
| ------- | -------------------------------------------------------------- | ----------------------------------------------------------- | ------ | ----------------------------------------------------------------------------- |
| OPT-001 | Seats bought and held by nobody, for products in service       | High: a count                                               | Low    | `SEAT_REDUCTION_DEPENDS_ON_TERMS`                                             |
| OPT-002 | Enabled, licensed users with no activity for the policy's days | Medium at most: reports can't see leave or retention        | Medium | `CHECK_LEAVE_RETENTION_SECURITY`, plus `INHERITED_FROM_GROUP` when it applies |
| OPT-003 | Disabled accounts that still hold licenses                     | Medium, or low when the account still shows recent activity | High   | `CHECK_MAILBOX_AND_LEGAL_HOLD`, plus `INHERITED_FROM_GROUP`                   |
| OPT-004 | The same license held directly and from a group                | High                                                        | Low    | `KEEP_GROUP_ASSIGNMENT`                                                       |
| OPT-008 | Licensed users without activity evidence                       | Low                                                         | Low    | `INSUFFICIENT_EVIDENCE`                                                       |

- **OPT-004 frees no seat.** Microsoft counts one license per user per product, however many ways it's
  assigned, so these recommendations always have 0 seats and are never double-counted.
- **OPT-002 only runs on good evidence.** That means activity that is available, names users, and is
  no more than 7 days old. Otherwise OPT-008 explains why, with one of `PERMISSION_MISSING`,
  `CONCEALED`, `UNAVAILABLE`, `NOT_READ`, `STALE_REPORT` or `NOT_IN_REPORT`. Missing evidence is never
  treated as inactivity (DON'T 09).
- **Group licenses are flagged.** A license that comes from a group can only be removed by changing
  the group (AT-009), and the recommendation says so.
- OPT-005, OPT-006 and OPT-007 come in slice 5.

### Versions and the evidence object

Each rule has a version, which changes whenever its logic does. A run stores every rule's version,
the snapshot it read, the policy it used, and how current the activity was. Each recommendation is
returned as PRD 7.1's evidence object: rule code and version, connection, source snapshot, activity
date, target, seats, confidence, risk, status, evidence (labeled facts) and blocking reasons. The
money fields (`potentialMonthly`, `realizableMonthly`, `billingRealization`) are present but null
until slice 4. The list of blocking reasons is defined in the engine and repeated in the API
contract. A unit test keeps the two equal.

### Runs are tied to their snapshot

An assessment always reads the snapshot that was current when it ran, and names users and products
from that same snapshot, so a later sync never changes it. When a snapshot is purged (ADR-010, plan
D7), its assessments go with it.

### Synchronous, in the request

An assessment runs inside the API request, in one tenant transaction, in the organization's
row-level security context. The rules are set-based SQL over indexed tables, and a 50,000-user
snapshot is well within a request. Recommendations are written in batches. If assessments ever
outgrow a request, they can move to the worker as a queued job without changing the rules.

### Policy and permissions

- **Policy:** each organization's inactivity threshold is 30, 60 or 90 days (default 90). It applies
  to the next run, is guarded by a version, and changes are audited.
- **Permissions:** `optimization.run` starts assessments and changes the policy (owner, IT admin).
  `optimization.read` reads them (also license manager and auditor). Every run is audited.

## Consequences

- **Free products count in OPT-001.** Unused seats of free products appear until slice 4 adds prices
  and can rank by money.
- **To confirm on a licensed tenant:** whether real usage reports and assignments produce the expected
  recommendations.
- **Tests depend on today's date.** The fake usage report is dated yesterday, relative to the day the
  tests run, so the 7-day freshness rule stays meaningful whenever they run.
