# ADR-021: Oversized plans, renewals and the signed-off report

- **Status:** Accepted for Phase 2 slice 5 (UNY-026, UNY-029, UNY-030). Decisions D13 to D16 confirmed
  by the owner on 2026-11-11, as recommended. Tested against a fake Microsoft built from the
  documentation. Not yet seen on a licensed tenant.
- **Date:** 2026-11-11
- **PRD references:** Sections 7 (OPT-005, 006, 007), 7.1, 8 (`GET /v1/renewals`), 9.1 (Renewals,
  Reports), 10 (Phase 2 exit: "signed-off assessment"), DO 17, DON'T 06, 07 and 16, AT-011, AT-012
- **Plan:** `docs/plans/phase-2-optimization.md`, section 7
- **Builds on:** ADR-015 (subscriptions, terms and prices), ADR-016 (the engine), ADR-020 (savings and
  review)

## Decisions

### OPT-005: a plan is oversized only when its premium features are already off (D12, D13)

Usage reports show mail, files and Teams activity. They can't show whether someone relies on Defender,
eDiscovery, Phone System or any other premium feature, so activity alone never proves a plan is too
big (AT-011).

- **The sync now stores each product's service plans** (`tenant_skus.service_plans`), from the same
  `subscribedSkus` call. No new permission.
- **A downgrade catalog** (`packages/optimization/src/downgrades.ts`) lists bigger plans and the smaller
  plan each could move to: Microsoft 365 E5 to E3, Office 365 E5 to E3, and Microsoft 365 Business
  Premium to Business Standard. It is generated from Microsoft's published service plan reference by
  `scripts/generate-downgrades.mjs`, never edited by hand.
- **Premium** means a per-user service plan that the tenant's copy of the bigger plan has, the smaller
  plan doesn't, and the catalog doesn't ignore. The catalog ignores only:
  - newer versions of apps the smaller plan also has (To-Do, Whiteboard, Forms, Stream, Project for
    the web, Power Apps, Power Automate, Power Virtual Agents, Dataverse for Teams, Kaizala)
  - infrastructure (`EXCHANGE_S_FOUNDATION`) and Lighthouse partner tooling
  - plans Microsoft marks retired

  A feature Unyzo has never heard of counts as premium. When Microsoft adds one, OPT-005 stops
  suggesting a downgrade until it's turned off too: the safe direction.

- **A candidate** is an enabled user whose every assignment of the bigger plan, direct or from a group,
  has every premium feature turned off. If any is on anywhere, there's no recommendation.
- **Review only:** medium confidence and medium risk at most, with `CHECK_PREMIUM_FEATURES`, and
  `INHERITED_FROM_GROUP` when a group is involved. The evidence lists the premium features checked, by
  Microsoft's names.
- **Money:** the bigger plan's price minus the smaller plan's, never below zero, and only when both
  have a price; otherwise it's unknown and counted as unpriced. When it can be realized depends on the
  bigger plan's terms alone (AT-012).
- **No double counting:** a user OPT-002 already flags as inactive is counted there in full, so their
  OPT-005 estimate is `NONE`, with `basis` saying where it's counted. This is the overlap ADR-020 said a
  future rule must handle.
- A snapshot synced before this slice has no service plans, so OPT-005 finds nothing in it.

### OPT-006: renewals coming up

A reminder for each billed subscription (not a trial, status Enabled or Warning) whose renewal date
is within 90 days, or whose notice deadline is within 30. The renewal date is the term end entered in
Unyzo, else Microsoft's next lifecycle date. The deadline is that date minus the notice days entered.

- Recommendations can now target one subscription (`target_type = 'SUBSCRIPTION'`, with
  `subscription_id`).
- High confidence when terms are entered, medium on Microsoft's date alone. High risk when the deadline
  is 14 days away or less, or has passed.
- No money (`NONE`): it's a prompt to decide, with `DECIDE_BY_NOTICE_DEADLINE`.
- The windows are constants for now (`RENEWAL_HORIZON_DAYS`, `RENEWAL_NOTICE_DAYS`,
  `RENEWAL_URGENT_DAYS`), shared with the renewals pipeline so both agree.

### OPT-007: duplicate subscriptions

Two or more billed subscriptions for the same product in one connection. Low confidence, no money,
with `CHECK_COTERMINATION_AND_PRICING`: whether they can be merged depends on end dates and prices
that Unyzo can't see.

### The renewals pipeline (UNY-030, D14)

- `GET /v1/renewals` (`contract.read`) lists every billed subscription in each connection's last
  complete sync, soonest notice deadline first: renewal date, deadline, days left, a stage
  (`NOTICE_PASSED`, `DECIDE_SOON`, `UPCOMING`, `LATER` or `NO_DATE`), licenses bought and assigned, and
  today's cost from the price book. Missing dates stay null.
- `PUT …/subscriptions/{id}/renewal-decision` (`renewal.manage`) records what the organization plans:
  renew, reduce to a number of licenses, or cancel, with an optional note. One per subscription, keyed
  by Microsoft's subscription ID like the terms, so it survives syncs. Version-guarded like the terms
  (`409 VERSION_CONFLICT`), audited as `renewal.decision_recorded` without the note text.
- It's a record for people. Unyzo changes nothing in Microsoft 365, and nothing acts on it.

### The report and sign-off (UNY-029, D15, D16)

- **A report page** (`/optimize/{run}/report`) shows one assessment in full: scope, data dates, rule
  versions, totals labelled potential or realizable, sign-off, and every recommendation with its
  evidence, checks, status and estimate. It prints, or saves as PDF, from the browser. A server-made
  PDF needs a headless browser in the API, so it waits.
- **A CSV export** (`GET /v1/optimization-runs/{id}/exports/recommendations`, `optimization.read`)
  streams the same recommendations, audited as `optimization.exported`, with the same spreadsheet-safe
  cells as the Phase 1 exports (ADR-013). Amount columns say they're estimates.
- **Sign-off** (`POST /v1/optimization-runs/{id}/sign-off`, `license.action.approve`) is allowed only
  when no recommendation is New or In review (`409 NOT_READY`), and only once (`409 SIGNED_OFF`). It
  records who, when, and the totals and decision counts as signed (`sign_off_totals`), audited as
  `optimization.run_signed_off`.
- **After sign-off the decisions are locked:** every review step except marking an approved item done
  gets `409 SIGNED_OFF`. The review step takes a share lock on the assessment and sign-off an update
  lock, so a reopen can't slip in while the assessment is being signed.

## Consequences

- **OPT-005 depends on the catalog staying current.** Microsoft changes plans. Regenerating the catalog
  and raising OPT-005's version is a maintenance task; until then, new features count as premium and
  only make OPT-005 more cautious.
- **OPT-005 fires rarely on purpose.** Many organizations never turn premium features off per user. The
  rule is conservative by design (D12); a looser version needs evidence Unyzo can't read today, such as
  Defender or Purview usage.
- **Renewal windows are fixed** at 90 and 30 days. Making them a policy setting is a small later change.
- **Sign-off is per assessment.** A new assessment starts unsigned, and decisions aren't carried over
  (as in ADR-020).
- **To confirm on a licensed tenant (slice 6):** real service plans and disabled plans, real
  subscription dates, and the report printed from a real assessment.
