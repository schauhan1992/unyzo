# Phase 2 plan: optimization

- **Status:** Decisions D9 to D12 confirmed by the owner on 2026-11-09, as recommended (section 6).
  Slices 1 (activity, ADR-014), 2 (subscriptions, terms and prices, ADR-015), 3 (the rule engine with
  OPT-001 to 004 and 008, ADR-016), 4 (savings estimates and the review workflow, ADR-020) and 5
  (oversized plans, renewals and the signed-off report, ADR-021) are built, and so is the usage-profile
  rule OPT-009 (ADR-022, section 8). Slice 6 (the live session) is deferred to the first pilot
  (owner decision, 2026-11-13).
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

| Slice                                 | Stories           | What you can see at the end                                                                                                          |
| ------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1. Activity                           | UNY-021           | Each user's last activity per workload and its date. Concealed or missing data shown honestly                                        |
| 2. Subscriptions, prices and terms    | UNY-022, 023      | Subscriptions with renewal dates. A price book and contract terms you can edit                                                       |
| 3. Rule engine and first rules        | UNY-024, 025      | Run an assessment: OPT-001, 002, 003, 004 and 008, each with evidence, confidence and risk                                           |
| 4. Savings and review                 | UNY-027, 028      | Potential and realizable amounts, NCE blocking (AT-012), and the review workflow                                                     |
| 5. Oversized plans, renewals, reports | UNY-026, 029, 030 | OPT-005, 006 and 007, the renewal pipeline, and an assessment report to sign off                                                     |
| 6. Live session                       | All               | Deferred to the first pilot (owner decision, 2026-11-13). A licensed tenant: real activity data, a real assessment, compared by hand |

## 5. Risks

- **A licensed tenant is needed.** Phase 2 is about licenses and their use, and the Phase 1 test
  tenant has none. Without one, slice 6 can't happen, and the rules are proven only against the
  documented shapes. The owner deferred slice 6 on 2026-11-13 ("Defer it, note it for the pilot"):
  Phase 2 is signed off as built and tested against the documented shapes, not yet checked on a real
  tenant. The check runs read-only on the first pilot customer's tenant, before any savings figure is
  shown to them, and covers every Phase 2 rule (OPT-001 to 008), the savings amounts and the report.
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

## 7. Slice 5 design

Slice 5 covers UNY-026 (oversized plans), UNY-029 (the report) and UNY-030 (renewals), plus OPT-005, 006
and 007. As before, **nothing changes in Microsoft 365.**

### OPT-005: oversized plan (AT-011)

Usage reports show mail, files and Teams activity, but **not** whether someone relies on a premium
security or compliance feature. So activity alone can never prove a plan is too big.

- **New data, no new permission:** the sync also stores each product's service plans (its features),
  from the same `subscribedSkus` call already made.
- **A versioned list of downgrade pairs** shipped with Unyzo, for example Microsoft 365 E5 to E3,
  Office 365 E5 to E3, and Microsoft 365 Business Premium to Business Standard. For each pair it lists
  the features that only the bigger plan has.
- **A candidate** is a user whose assignments of the bigger plan have **every one of those premium
  features turned off**, so dropping to the smaller plan removes nothing they have. If any premium
  feature is on, there's no recommendation: Unyzo can't see whether it's used (AT-011).
- **Review only, never high confidence** (D12). The evidence lists the premium features and their state.
- **Money:** the price difference, only when both plans have a price; realizable according to the
  bigger plan's terms, as in slice 4.

### OPT-006: renewal coming up

A reminder for each subscription whose renewal date (the entered term end, or else Microsoft's next
lifecycle date) is within **90 days**, or whose notice
deadline (renewal date minus notice days) is within 30 days. The evidence shows seats bought, seats
assigned, the price and the deadline. Risk is high when the deadline is under 14 days away or has passed.
No money: it's a prompt to decide.

### OPT-007: duplicate subscriptions

Two or more active, non-trial subscriptions for the same product in one connection. Review only, low
confidence, no money: merging them depends on co-termination and pricing that Unyzo can't see.

### Renewals pipeline (UNY-030)

- `GET /v1/renewals` (`contract.read`): every subscription with its renewal date, notice deadline,
  commitment, seats bought and assigned, and monthly cost at today's price, soonest deadline first.
  Missing dates or terms are shown as missing, never guessed.
- **A renewal decision** (`renewal.manage`): record what you plan to do at renewal (renew, reduce to N
  seats, or cancel) with a note. Version-guarded and audited, like the review workflow. It's a record
  for people; Unyzo doesn't act on it.
- A **Renewals** screen, as in the PRD sitemap.

### The assessment report and sign-off (UNY-029, exit criterion)

- **A report page** for one assessment: scope, data dates, every recommendation with its evidence,
  status and amounts, the totals labelled potential or realizable, and what's missing. Laid out to print
  or save as PDF from the browser.
- **A CSV export** of the same recommendations, streamed and audited like the Phase 1 exports.
- **Sign-off** (`license.action.approve`): allowed only once every recommendation is decided (approved,
  rejected or done). It records who signed, when, and the totals, and is audited. After sign-off, that
  assessment's decisions are locked, except marking approved items done.

### Decisions for the owner

| #   | Decision                              | Confirmed by the owner on 2026-11-11, as recommended                                         |
| --- | ------------------------------------- | -------------------------------------------------------------------------------------------- |
| D13 | What makes a plan "oversized"?        | **Every premium feature already turned off** for that user. Otherwise no recommendation      |
| D14 | Record renewal decisions?             | **Yes**, as a version-guarded, audited record. Unyzo doesn't act on it                       |
| D15 | Report format                         | **A printable page plus CSV.** A server-made PDF needs a headless browser, so it comes later |
| D16 | When can an assessment be signed off? | **Only once every recommendation is decided,** then its decisions are locked                 |

## 8. Usage-profile rule design

Built as designed below; ADR-022 has the details.

Approved in principle by the owner on 2026-11-13 ("yes add the usage-profile rule after slice 5"). A
conversation starter for partners: people on a premium plan who, as far as the usage report shows,
only use email. Separate from OPT-005, which needs premium features switched off. **Review only, and
never counted as a saving until someone confirms it.** Nothing changes in Microsoft 365.

### What it looks at

The usage report Unyzo already reads (`getOffice365ActiveUserDetail`, 180 days) gives each user's last
activity in mail, OneDrive, SharePoint, Teams, Viva Engage and Skype. It can't see desktop Office apps,
Defender, Intune, Conditional Access, retention or legal hold.

### Proposed rule: OPT-009, premium plan used only for mail

- **Who:** enabled users on a premium plan (Microsoft 365 E3 or E5, Office 365 E3 or E5, Microsoft 365
  Business Standard or Premium) whose report row is fresh and named, as for OPT-002.
- **Mail-only:** mail activity within the rule's own window, and no OneDrive, SharePoint, Viva Engage or
  Skype activity in it. Teams activity is allowed ("mail plus Teams").
- **The window (D18):** any whole number of days from 14 to 180, default 90. Unyzo's operators set a
  platform default (`platform.feature.manage`), and each organization's admin can override it on the
  Optimize settings (`optimization.run`). Both changes are version-guarded and audited, and an
  assessment records the window it used.
- **Left alone:** inactive users (OPT-002 covers them), disabled accounts (OPT-003), users OPT-005
  already flags, and everyone when activity evidence is missing (OPT-008 says why).
- **Suggestion:** Business Standard or Premium to **Business Basic**; the enterprise plans to
  **Office 365 E1**. Both keep mail and Teams, and drop desktop Office apps.
- **Low confidence, high risk,** with a check listing what the report can't see: desktop Office apps,
  Defender, Intune, Conditional Access, retention and legal hold.

### Money

The price difference is shown on each recommendation as a **possible saving, needing confirmation**.
It never enters the realizable totals, and the assessment shows it as its own line, so the headline
figures don't change. A new realization value, `UNCONFIRMED`, marks it.

### Decisions for the owner

| #   | Decision                           | Confirmed by the owner on 2026-11-27                                                               |
| --- | ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| D17 | Rule code and name                 | **OPT-009, "Premium plan used only for mail"**                                                     |
| D18 | Which window counts as "only mail" | **Its own setting, 14 to 180 days (default 90):** a platform default, overridable per organization |
| D19 | Smaller plan suggested             | **Business Basic** for Business plans, **Office 365 E1** for enterprise plans                      |
| D20 | How the money is shown             | **A separate "needs confirmation" line,** never in potential or realizable totals                  |

Reading Microsoft's separate Microsoft 365 Apps usage report (same permission) would show desktop app
use and could raise confidence later. It isn't part of this rule.
