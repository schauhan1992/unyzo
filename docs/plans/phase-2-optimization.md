# Phase 2 plan: optimization

- **Status:** Decisions D9 to D12 confirmed by the owner on 2026-11-09, as recommended (section 6).
  Slices 1 (activity, ADR-014), 2 (subscriptions, terms and prices, ADR-015), 3 (the rule engine with
  OPT-001 to 004 and 008, ADR-016) and 4 (savings estimates and the review workflow, ADR-020) are built.
  Slices 5 and 6 are not.
- **Date:** 2026-11-09
- **PRD scope:** UNY-021 to UNY-030 (section 10, Phase 2), with sections 5 (commercial and optimization
  tables), 6.2, 7, 7.1 and 9, DO 16 to 18, DON'T 06 to 10 and 16, and AT-009 to AT-012
- **Exit criterion (PRD):** an explainable rule engine and a signed-off assessment, with conservative
  financial output

## 1. What Phase 2 delivers

A business runs an **assessment** of its Microsoft 365 tenant and gets **recommendations**. Each
recommendation:

- comes from a **numbered, versioned rule**, not from guesswork or a language model
- shows its **evidence**: the snapshot, the activity data and its date, and the license involved
- has a **confidence** and a **risk**, and says what would block acting on it
- shows money **only when Unyzo knows the price and the contract allows a saving**, and labels it as
  potential or realizable, never as verified

People review recommendations and approve, reject or mark them done. **Phase 2 changes nothing in
Microsoft 365.** Changing licenses is a separate, elevated permission, and it comes in Phase 3
(UNY-038).

**Not in Phase 2:** license changes in Microsoft, partner pricing from Partner Center, verified savings
from real bills, email reminders and AI explanations (ADR-007).

## 2. Microsoft facts this plan relies on

Checked against Microsoft's documentation on 2026-11-09. To be confirmed in a live session.

| Need                       | Source                                                                            | Application permission  | Limits                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| Per-user activity          | Usage report `getOffice365ActiveUserDetail(period='D30')` and similar             | `Reports.Read.All`      | Up to about 48 hours old. **Names are concealed by default**: then rows can't be matched to users (AT-010). CSV |
| Last sign-in               | `users?$select=signInActivity`                                                    | `AuditLog.Read.All`     | Needs an Entra ID P1 or P2 license in the customer's tenant. Not backfilled                                     |
| Subscriptions and renewals | `directory/subscriptions`: status, total licenses, trial, `nextLifecycleDateTime` | `Organization.Read.All` | No prices, commitment type or cancellation window                                                               |
| Prices and contract terms  | Not available through Graph                                                       | None                    | Entered in Unyzo, or Partner Center in Phase 3                                                                  |

## 3. Design

### Deterministic rules (PRD section 7)

| Rule    | Signal                               | Phase 2 behavior                                                                                                                    |
| ------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| OPT-001 | Paid seats nobody holds              | Reallocate now. A money saving only if the contract allows reducing the count (AT-012)                                              |
| OPT-002 | Inactive user, 30/60/90 days         | Needs fresh activity data that names the user. Missing or concealed data is never treated as inactivity (DON'T 09)                  |
| OPT-003 | Disabled account still licensed      | Always shows the checks to make first: mailbox, legal hold, retention. Never high confidence on its own                             |
| OPT-004 | Same license direct and from a group | The direct copy is the candidate. Never counted twice, and never a removal of the group's license (AT-009)                          |
| OPT-005 | Oversized plan                       | See decision D12                                                                                                                    |
| OPT-006 | Renewal coming up                    | Uses renewal dates and the notice window. A reminder, with the products' current use                                                |
| OPT-007 | Duplicate subscriptions              | Two subscriptions for the same product. Review only                                                                                 |
| OPT-008 | Missing usage data                   | An explicit **INSUFFICIENT_EVIDENCE** result, with the reason: no permission, concealed names, report too old, or not yet available |

Each rule has a code and a version. Each run records the snapshot and activity data it used, so a
recommendation can be explained later even after newer syncs.

### Money (DO 17, DON'T 06, 07, 16)

- **Price book:** prices per product, per currency, effective from a date. Stored as exact decimals.
  Never JavaScript floating point.
- **Terms:** per subscription, the commitment (monthly, annual or three-year), billing frequency, term
  end and notice window.
- **Three figures,** as in PRD 7.1:
  - **Potential:** candidate seats × price, if a price is known.
  - **Realizable:** only what the terms allow to be reduced, and when (for example "at renewal on
    1 March").
  - **Verified:** needs real bills, so it is always empty in Phase 2.
- **No price, no money:** a recommendation without a price shows seats only, never a guessed amount.

### Review workflow

Recommendations move from **New** to **In review**, then **Approved** or **Rejected**, then **Done**,
which someone marks after changing the license themselves in Microsoft. Each step is audited, needs a
permission (`license.action.propose`, or `license.action.approve` to approve or reject), and is
guarded against two people changing the same item at once. ADR-020 has the details.

### Data model

| Table                                     | Purpose                                                                                             |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `user_activity_snapshots`                 | Per user, per workload: last activity date, and the report's date. Concealed rows marked as such    |
| `commercial_subscriptions`                | From Graph: product, total licenses, status, trial, next lifecycle date                             |
| `subscription_terms`                      | Entered: commitment type, term start and end, notice window                                         |
| `price_book_entries`                      | Entered: product, currency, unit cost, effective from and to                                        |
| `optimization_policies`                   | Per organization: inactivity threshold (30, 60 or 90 days), excluded users, such as shared accounts |
| `optimization_runs` and `recommendations` | One run per assessment. Recommendations hold the evidence object from PRD 7.1                       |
| `savings_estimates`                       | Potential and realizable amounts, with currency and price used                                      |

All are tenant-scoped with forced row-level security and composite foreign keys, as in Phase 1.

## 4. Delivery order

| Slice                                 | Stories           | What you can see at the end                                                                   |
| ------------------------------------- | ----------------- | --------------------------------------------------------------------------------------------- |
| 1. Activity                           | UNY-021           | Each user's last activity per workload and its date. Concealed or missing data shown honestly |
| 2. Subscriptions, prices and terms    | UNY-022, 023      | Subscriptions with renewal dates. A price book and contract terms you can edit                |
| 3. Rule engine and first rules        | UNY-024, 025      | Run an assessment: OPT-001, 002, 003, 004 and 008, each with evidence, confidence and risk    |
| 4. Savings and review                 | UNY-027, 028      | Potential and realizable amounts, NCE blocking (AT-012), and the review workflow              |
| 5. Oversized plans, renewals, reports | UNY-026, 029, 030 | OPT-005, 006 and 007, the renewal pipeline, and an assessment report to sign off              |
| 6. Live session                       | All               | A licensed tenant: real activity data, a real assessment, compared by hand                    |

## 5. Risks

- **A licensed tenant is needed.** Phase 2 is about licenses and their use, and the Phase 1 test
  tenant has none. Without one, slice 6 can't happen, and the rules are proven only against the
  documented shapes. A Microsoft 365 developer sandbox, a paid trial, or a pilot customer is needed
  before Phase 2 can be signed off.
- **New permissions mean consenting again.** Adding `Reports.Read.All` (and the permissions in D9 and
  D10) means every connected tenant must approve again. Until they do, activity rules return
  INSUFFICIENT_EVIDENCE, and the connection says what's missing.
- **Concealed names are common.** Many tenants conceal names in reports, which the PRD says must produce
  insufficient evidence, not guesses. The screen explains how an administrator can change it.
- **Prices are typed in.** Wrong prices give wrong amounts. Each amount shows the price and its date.

## 6. Decisions for the owner

| #   | Decision                                             | Confirmed                                                                                                               |
| --- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| D9  | Where does activity come from?                       | **Usage reports (`Reports.Read.All`) only for now.** They work on every tenant. Sign-in data needs P1 or P2, so later   |
| D10 | Read subscriptions and renewal dates from Microsoft? | **Yes, add `Organization.Read.All`.** It reverses D4's "no", now with a feature that needs it                           |
| D11 | Where do prices and terms come from?                 | **Entered in Unyzo,** per organization. Partner Center pricing is Phase 3                                               |
| D12 | How far does OPT-005 (oversized plan) go?            | **Review only, never high confidence,** with the premium features it would remove listed for a person to check (AT-011) |
