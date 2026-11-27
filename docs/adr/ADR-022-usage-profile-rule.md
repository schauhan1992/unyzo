# ADR-022: The usage-profile rule, OPT-009

- **Status:** Accepted. Approved in principle by the owner on 2026-11-13; decisions D17 to D20 confirmed
  on 2026-11-27. Tested against a fake Microsoft built from the documentation. Not yet seen on a
  licensed tenant (that check is deferred to the first pilot).
- **Date:** 2026-11-27
- **PRD references:** Sections 7 and 7.1, DON'T 06, 09 and 10, AT-010, AT-011
- **Plan:** `docs/plans/phase-2-optimization.md`, section 8
- **Builds on:** ADR-014 (user activity), ADR-016 (the engine), ADR-020 (savings), ADR-021 (OPT-005)

## Context

Partners want "these people only use email" as a conversation starter. OPT-005 only fires when a
plan's premium features are switched off, which many organizations never do. The usage report Unyzo
already reads shows mail, OneDrive, SharePoint, Teams, Viva Engage and Skype activity, but not desktop
Office apps, Defender, Intune, Conditional Access, retention or legal hold. So a usage profile can
start a conversation, never prove a plan is too big (AT-011).

## Decisions

### OPT-009, "Premium plan used only for mail" (D17)

- **Who:** enabled users holding Microsoft 365 E3 or E5, Office 365 E3 or E5, or Microsoft 365 Business
  Standard or Premium, directly or from a group.
- **Mail-only:** mail activity within the window, and no OneDrive, SharePoint, Viva Engage or Skype
  activity in it. Teams activity is allowed.
- **Only with fresh, named activity,** as for OPT-002. Otherwise OPT-008 says why (DON'T 09, AT-010).
- **Left out:** users OPT-002 (inactive) or OPT-005 (premium features off) already flag, and disabled
  accounts (OPT-003). Nobody gets two suggestions for one plan.
- **Low confidence, high risk,** with `CHECK_WHAT_REPORTS_CANNOT_SEE`, and `INHERITED_FROM_GROUP` when
  a group is involved. The evidence shows the dates it relied on and the window.

### Its own window, set at two levels (D18)

- Any whole number of days from 14 to 180, default 90. 180 is the longest period the report covers.
- **A platform default,** in `platform_optimization_settings` (one row), changed only with
  `platform.feature.manage`: `GET` and `PUT /v1/platform/optimization-settings`, version-guarded and
  recorded in the platform audit log as `platform.optimization_settings.changed`. A new Platform
  defaults page shows it to Unyzo's operators.
- **An organization override,** in `optimization_policies.mail_only_days`, set with `optimization.run`
  through the existing policy route (`mailOnlyDaysOverride`; null goes back to the default, and leaving
  it out keeps it). Audited with the rest of the policy.
- Each assessment records the window it used (`optimization_runs.mail_only_days`), so its results can
  be explained after either setting changes.

### The smaller plan (D19)

Business Standard and Premium move to Business Basic; the enterprise E3 and E5 plans to Office 365 E1.
Both keep mail and Teams and drop desktop Office apps. The product IDs come from Microsoft's published
licensing reference (`packages/optimization/src/usage-profile.ts`).

### Money needs confirmation (D20)

- The bigger plan's price minus the smaller plan's, never below zero, and only when both have a price;
  otherwise unknown and counted as unpriced. Estimated when the assessment runs, like every amount
  (ADR-020).
- Its realization is a new value, `UNCONFIRMED`, with nothing realizable.
- The assessment's potential and realizable totals leave it out. It appears as its own line,
  `unconfirmedMonthly` and `unconfirmedCount`, worded as possible only if someone confirms the smaller
  plan is enough.

## Consequences

- **The headline figures don't change** with OPT-009, so a partner can't mistake a guess for a saving.
- **Desktop app use isn't checked.** Microsoft's separate Microsoft 365 Apps usage report (same
  permission) could show it and raise confidence later; that's a follow-up, not part of this rule.
- **One platform setting now exists outside feature flags.** If more appear, they belong in the same
  table and page.
- **To confirm on a licensed tenant (the deferred pilot check):** real activity dates producing the
  expected mail-only users.
