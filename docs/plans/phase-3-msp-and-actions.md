# Phase 3 plan: MSPs and controlled license actions

- **Status:** Approved by the owner on 2026-11-28, as written, with decisions D21 to D26 as recommended
  (section 6). D25 also settles Migration Studio's M3. Slice 1 (secrets and the permission list,
  ADR-023), slice 2 (partners and grants, ADR-024), slice 3 (the portfolio, ADR-025), slice 4
  (write consent, change requests and approvals, ADR-026) and slice 5 (running approved changes,
  ADR-027), slice 5b (subscription reconciliation, ADR-028) and offboarding (ADR-029) are built; the
  rest are not.
- **Order changed:** on 2026-11-28 the owner chose the Master Product Plan's order after the
  portfolio slice (section 8).
- **Date:** 2026-11-28
- **PRD scope:** UNY-031 to UNY-042 (section 10, Phase 3), with sections 2, 3 and 3.1 (the trust
  model), 6.1 and 6.2, 8 (`/v1/relationships`, `/v1/action-requests`), DO 06, 12, 27 and 29, DON'T 01
  to 03, 08, 14, 15 and 24, and AT-003, AT-004, AT-009 and AT-013 to AT-018
- **Amendment 001:** Phase 3 also builds the shared foundation Migration Studio needs: module
  entitlements (ADR-018), Key Vault, and a permission list per capability
- **Exit criterion (PRD):** multiple scoped partner customers, and approved, reconciled license actions

## 1. What Phase 3 delivers

- **MSPs work for their customers, only as far as each customer allows.** A customer approves a
  partner, then grants named partner staff specific actions, for a limited time, and can revoke at
  any moment. A partner never owns a customer's data, and nothing is inherited.
- **The first changes to Microsoft 365.** Removing or assigning a license, from a reviewed
  recommendation or by hand: a dry run, an approval by someone allowed to approve, then one write to
  Microsoft, checked afterwards. Write access is a separate, visible consent by the customer.
- **Plans and billing.** What an organization has bought decides which modules it can use (ADR-018).

**Not in Phase 3:** Partner Center or CSP ordering (buying or reducing subscriptions), white labelling,
Google Workspace, Migration Studio itself, and AI explanations.

## 2. Microsoft facts this plan relies on

Checked against Microsoft's documentation on 2026-11-28. To be confirmed in a live session.

| Need                    | Source                                   | Permission                                                        | Notes                                                                                                                   |
| ----------------------- | ---------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Assign or remove        | `POST /users/{id}/assignLicense`         | `LicenseAssignment.ReadWrite.All` (least privileged, application) | `addLicenses` (SKU and disabled plans) and `removeLicenses`. The page says nothing on errors, throttling or idempotency |
| Group-inherited license | `POST /groups/{id}/assignLicense`        | Same family                                                       | A user's inherited copy can't be removed on the user (AT-009, DON'T 08). Phase 3 never changes groups                   |
| Read back the result    | `GET /users/{id}` with assigned licenses | Read permission already granted                                   | Used to reconcile every write (AT-015, DON'T 15)                                                                        |

## 3. Design

### 3.1 Partners, grants and revocation (UNY-031, 032, 041)

- **Relationships:** a partner organization requests one (`POST /v1/relationships`); the customer's
  owner approves or declines it. Either side can end it. The tables already exist (Phase 0); today
  grants are never evaluated, so partners are always denied.
- **Grants:** the customer grants a named partner member specific permissions (from the same registry,
  such as `license.read` or `license.action.propose`), optionally limited to connections, until a date.
  Never more than the customer's own roles allow.
- **The access guard** resolves the actor, the effective (customer) organization and a live grant on
  every request. Row-level security gets the customer's organization only through a valid grant, never
  from what the client sends (DON'T 01, 03, AT-003).
- **Revocation** stops new requests at once and blocks anything queued for that partner (AT-004). Two
  partners with grants to the same customer never see each other's work (AT-016).
- **Partner roles:** `partner_admin` manages relationships and staff; `partner_technician` acts only
  through grants; `partner_commercial` sees licenses and renewals read-only.

### 3.2 Portfolio, renewals and exports across customers (UNY-033, 034, 042)

- **Portfolio:** a partner sees each customer it holds a grant for: connection health, licenses,
  the latest assessment's totals, and renewals due. Every figure comes from that customer's own data,
  read through the grant, one customer at a time.
- **Renewals across customers:** the slice 5 pipeline, for every granted customer, soonest deadline
  first.
- **Exports:** the CSV exports, across customers, only with `license.read` on each.

### 3.3 Write access and license actions (UNY-035 to 038)

- **Elevated consent (UNY-036):** writing needs `LicenseAssignment.ReadWrite.All`, which the read-only
  inventory app doesn't have. The customer's owner sees exactly what it allows and approves it
  separately (PRD 6.1). Without it, actions show as unavailable and say why.
- **An action request** (`POST /v1/action-requests`) names the users, the licenses to remove or assign,
  and the recommendation it came from, if any. Unyzo first **dry-runs** it against the last sync and
  Microsoft's current state: a group-inherited license is refused (AT-009), and a missing license or
  seat is reported.
- **Approval** (`license.action.approve`) records who approved and when. Recommended: never the person
  who requested it (decision D23).
- **Execution** (`license.action.execute`):
  - checks the request is still current, and refuses it if anything changed since approval (AT-013)
  - writes to Microsoft once per user, with an idempotency key, so a repeat can't write twice (AT-014)
  - after an unknown failure, reads Microsoft's state before any retry, never retrying blindly (AT-015,
    DON'T 15)
  - records each user's outcome, and marks the recommendation done only when Microsoft shows the change
- **Subscription reconciliation (UNY-035):** after actions, compare what Microsoft reports (seats
  bought and assigned, renewal dates) with the terms, prices and renewal decisions in Unyzo, and list
  the differences for a person to resolve. Unyzo never orders or cancels seats.
- Every step is audited. No step runs on its own: every write needs a person's approval (DO 29).

### 3.4 Plans, entitlements and billing (UNY-039, 040; ADR-018)

- **Plans** grant modules (`LICENSE_OPTIMIZATION`, `MIGRATION_STUDIO`) with limits; an organization's
  subscription to a plan gives its entitlements. The access guard checks a route's module after its
  permission. Existing organizations get `LICENSE_OPTIMIZATION`, so nothing breaks.
- **Limits are enforced** (AT-017), and the screens say what isn't bought and how to get it.
- **Billing webhooks:** a payment provider's events are stored once by their event ID, so a repeat
  has one effect (AT-018), and update the subscription.

### 3.5 Shared foundation (Amendment 001)

- **Secrets (UNY-007):** credentials move behind a small interface, backed by Azure Key Vault with a
  managed identity in Azure, and by the environment in local development and tests.
- **A permission list per capability:** each feature declares the Microsoft permissions it needs
  (read inventory, read usage, write licenses), so consent screens and checks come from one list.

## 4. Delivery order

| Slice                              | Stories               | What you can see at the end                                                         |
| ---------------------------------- | --------------------- | ----------------------------------------------------------------------------------- |
| 1. Foundation                      | UNY-007, M-002, M-003 | Secrets behind Key Vault; a permission list per capability. No visible change       |
| 2. Partners and grants             | UNY-031, 032, 041     | A partner requests, a customer approves and grants, staff act within it, revocation |
| 3. Portfolio and partner views     | UNY-033, 034, 042     | A partner's customers, renewals across them, and exports                            |
| 4. Write consent and dry runs      | UNY-036, 037          | Customers grant write access; action requests with dry runs and approvals           |
| 5. Execution and reconciliation    | UNY-038, 035          | Approved actions change licenses in Microsoft, checked afterwards                   |
| 6. Plans, entitlements and billing | UNY-039, 040, M-001   | Modules gated by what's bought; payment events update subscriptions                 |
| 7. Live session                    | All                   | A real partner and customer tenant, with real license changes, compared by hand     |

Slices 1 to 3 change nothing in Microsoft. Slice 5 is the first to write to a customer's tenant.

## 5. Risks

- **Writes are the first irreversible step.** A wrong removal can cost a user access to mail or files.
  Hence dry runs, separate approval, one write per user and reading back every result.
- **A tenant to write to is needed.** Like Phase 2's live session, slice 7 needs a licensed tenant
  that permits changes: a developer sandbox, a paid trial or a pilot customer who agrees.
- **Key Vault needs Azure.** Slice 1 needs an Azure subscription, a vault and a managed identity for
  the deployed API, or it stays on the environment until deployment.
- **Payment provider terms and tax.** Taking money needs a merchant account, and invoices may need
  GST handling, which is outside Unyzo's scope (PRD: not an accounting suite).

## 6. Decisions for the owner

| #   | Decision                                | Confirmed by the owner on 2026-11-28                                                                             |
| --- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| D21 | Where do credentials live?              | **Azure Key Vault in Azure, the environment locally,** behind one interface. Needs an Azure subscription         |
| D22 | How is write access consented?          | **A separate Microsoft app for writes,** consented on its own, so read-only customers never grant it             |
| D23 | Can someone approve their own action?   | **No: the approver must be a different person** from the requester                                               |
| D24 | Which license actions in Phase 3?       | **Remove a direct license, assign a license, and swap one for another** (OPT-005, 009). Never groups             |
| D25 | Whose entitlement does an MSP use? (M3) | **The customer's.** A partner acts in the customer's organization, so the customer's plan applies                |
| D26 | Which payment provider?                 | **Decide in slice 6.** Razorpay suits INR in India; Stripe suits other countries. Until then, plans set by Unyzo |

## 7. Slice 2 design: partners and grants

Built as designed below; ADR-024 has the details.

UNY-031, 032 and 041. Nothing here changes Microsoft 365.

### How access works

- **Today** a partner member who names a customer's organization is refused at the membership check,
  and nothing reads the relationship or grant tables. Slice 2 adds one more path, tried only when the
  person isn't a member of the organization they name.
- **A live grant** lets the request in only if all of these hold at that moment:
  - the grant names this person's membership in the partner organization, which is active
  - the relationship between the two organizations is active, and both organizations are active
  - the grant isn't revoked and hasn't expired
- **Its permissions** are the grant's own list, never more than the customer's grantable list (D28).
  The partner's own roles in their organization never carry over.
- **The request then runs as the customer** (the same row-level security as the customer's own staff),
  one customer at a time, as ADR-002 planned. Every allowed and denied action is audited in the
  customer's log with the grant and the partner organization, so the customer sees who acted, for whom
  and under which grant.
- **Revocation** takes effect on the next request: there is no cache. Ending a relationship revokes
  all its grants.

### The flow

1. **The customer creates an invitation code** (an owner, `partner.relationship.manage`): single use,
   valid 7 days.
2. **The partner's admin requests a relationship with that code** (`POST /v1/relationships`). It
   starts as pending.
3. **The customer's owner approves or declines it.** Either side can end it later.
4. **The customer grants named partner staff** specific permissions until a date. The customer can
   change or revoke a grant at any time.
5. **Partner staff pick the customer** from their organization switcher, and the screens show they're
   acting for the customer, through which partner.

### Screens

- **Customer:** a Partners page with invitation codes, pending requests, active partners, their staff's
  grants, and revoke buttons.
- **Partner:** a Customers page with requests, relationships and the staff each customer granted.
- **Everywhere:** a banner while acting for a customer.

### Decisions for the owner

| #   | Decision                                  | Confirmed by the owner on 2026-11-28                                                                                                                                     |
| --- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D27 | How does a partner find a customer?       | **An invitation code from the customer, then the customer approves.** Partners can't look customers up                                                                   |
| D28 | Which permissions can a customer grant?   | **Read and propose:** licenses, users, optimization, contracts and renewals, running assessments, proposing changes. Not approving, members, billing or partner settings |
| D29 | How long can a grant last?                | **Up to one year, 90 days by default,** renewable by the customer                                                                                                        |
| D30 | Can a grant be limited to one connection? | **Not in slice 2:** a grant covers the customer's whole organization. Per-connection limits come later if needed                                                         |

## 8. Owner decision: the Master Product Plan's order (2026-11-28)

The owner compared this plan with the Unyzo Master Product Plan (November 2026, planning edition) and
chose its order for what follows the portfolio. The owner's words: "Product plan's order".

| Order | Work                                                                | Was                 |
| ----- | ------------------------------------------------------------------- | ------------------- |
| 1     | Slice 3: the MSP portfolio                                          | Unchanged           |
| 2     | Microsoft 365 administration writes: license changes with approvals | Slices 4 and 5      |
| 3     | Onboarding and offboarding (the product plan's IT automation)       | New: not in the PRD |
| 4     | Billing                                                             | Slice 6             |
| 5     | Migration Studio                                                    | PRD Phase 4         |

- **License changes** keep this plan's design: separate write consent (D22), dry runs, four-eyes
  approval (D23), one checked write per user (AT-013 to AT-015), and the actions in D24.
- **Onboarding and offboarding** get their own design, for approval, before any code. The product plan
  requires checking retention, legal hold, mailbox size and licensing before removing anything.
- **Billing:** the product plan proposes per-user tiers (Free, Business, Professional, Enterprise, MSP)
  where ADR-018 sells modules. Which model billing follows is decided when that slice starts.
- **The live session** (slice 7) still needs a licensed tenant that allows changes. It runs when one is
  available.

## 9. Slice 3 design: the partner portfolio

Built as designed below; ADR-025 has the details.

UNY-033 (portfolio), 034 (renewals across customers) and 042 (exports). Read only: nothing changes in
Microsoft 365 or in any customer's data.

### Whose portfolio

A partner sees customer data only through a grant to a named person (ADR-024). So the portfolio is
**each person's**: the customers that granted them access, read one customer at a time through that
grant, with the same checks as every other request. A partner admin with no grants sees the
relationships on the Partners page, but no customer data.

### What it shows, per customer

| Figure                                                        | Needs (granted by the customer) |
| ------------------------------------------------------------- | ------------------------------- |
| The grant: partner, permissions and end date                  | Always                          |
| Connection health: status, last sync, sync errors             | `connection.read`               |
| Licenses: bought, assigned, spare                             | `license.read`                  |
| The latest assessment: date, potential and realizable savings | `optimization.read`             |
| Renewals: how many in the next 90 days, the nearest deadline  | `contract.read`                 |

A figure the customer didn't grant shows as "not granted", never as zero. A customer whose grant ends
or is revoked disappears on the next load.

### Renewals across customers

Every granted customer's renewals in one list, soonest notice deadline first, with the customer's name:
the slice 5 pipeline, for each customer that granted `contract.read`.

### Exports

Two CSV files: the portfolio (one row per customer) and renewals across customers. Each counts as an
export of that customer's data, so it's recorded in each customer's audit log, through the grant.

### Screens

A **Portfolio** page, shown to anyone holding a live grant: the table of customers, the renewals list,
and the two downloads. Selecting a customer opens it through the grant, as the switcher does now.

### Decisions for the owner

| #   | Decision                                  | Confirmed by the owner on 2026-11-28                                                         |
| --- | ----------------------------------------- | -------------------------------------------------------------------------------------------- |
| D31 | Whose portfolio is it?                    | **Each person's own grants.** A partner admin needs grants of their own to see customer data |
| D32 | What does it show per customer?           | **Connection health, licenses, the latest assessment and renewals,** each only where granted |
| D33 | Are portfolio exports audited, and where? | **Yes, in each customer's own audit log,** like the existing exports                         |
| D34 | How many customers per person?            | **Up to 200,** loaded together. Paging comes later if a partner outgrows it                  |

## 10. Slice 4 design: write consent, change requests, dry runs and approvals

UNY-036 (write consent) and UNY-037 (action requests, dry runs and approvals). **Nothing is written to
Microsoft 365 in this slice:** an approved request waits for slice 5, which runs it. Decisions D35 to
D38 were confirmed by the owner on 2026-11-28, and the owner approved this section the same day.

Built as designed below, with three details settled while building (ADR-026 has the rest): Remove can
take several licenses, so OPT-002 and OPT-003 remove all of a user's direct licenses in one call; the
web asks for changes by hand one user at a time, from the Users page, while the API takes up to 50; and
an expired request stays open, as described under Approval.

### Write access, consented separately (D22)

- **A second Microsoft app** (the "actions" app) asks for one permission,
  `LicenseAssignment.ReadWrite.All` (`CAPABILITIES.licenseWrite`). Customers that only want reports
  never grant it.
- **Allowing changes:** on the Connections page, someone with `connection.authorize` (the owner or IT
  admin, never partner staff) sees exactly what the permission allows and chooses **Allow license
  changes**. Microsoft's admin consent follows, with a state tied to the person and organization, as
  for the read-only connection, and only for the tenant already connected.
- **Checked without changing anything:** Unyzo asks Microsoft for an actions-app token for that tenant
  and reads the permissions in it. The permission must be there; no license is touched to find out.
  The connection records who allowed it and when, and the check repeats before every dry run.
- **Removing it** is the customer's, in Microsoft (Enterprise applications). Unyzo notices at the next
  check and shows changes as unavailable, saying why.
- **Credentials:** `MICROSOFT_ACTIONS_CLIENT_ID` and `MICROSOFT_ACTIONS_CLIENT_SECRET` (Key Vault when
  deployed, ADR-023). Without them, the page says write access isn't set up, and nothing else changes.

### A change request

One request covers one connection and up to **50 users** (D38), each with **one change** (D24):

| Change | Microsoft call (slice 5)                     | What it does                                            |
| ------ | -------------------------------------------- | ------------------------------------------------------- |
| Remove | `assignLicense` with `removeLicenses`        | Removes **direct** copies of one or more licenses       |
| Assign | `assignLicense` with `addLicenses`           | Gives the user a license, with all its service plans on |
| Swap   | Both in **one** call, so it can't half-apply | Replaces one license with another, such as E5 with E3   |

It records who asked, through which grant if any, a reason, and where it came from (D36):

- **From recommendations:** select approved recommendations (ADR-020) on Optimize and choose
  **Request change**. OPT-002 and OPT-003 become a removal, OPT-004 a removal of the direct copy, and
  OPT-005 and OPT-009 a swap to the smaller plan in the downgrade catalog. Each line keeps its
  recommendation, which slice 5 marks applied once Microsoft shows the change.
- **By hand:** pick users from the inventory, then remove, assign or swap.

A user can be in only **one open request at a time**, so two requests can't change the same user in
different ways.

### The dry run

Runs when the request is created, and again whenever someone asks. For each user it reads Microsoft's
current state (`GET /users/{id}` with `assignedLicenses`, `licenseAssignmentStates` and
`usageLocation`, through the read-only app) and compares it with the last sync. Each line gets **OK**,
**Warning** or **Refused**, with its reasons shown:

| Check                                                             | Result                                                                         |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| The user no longer exists, or already has what's requested        | Refused                                                                        |
| Removing a license the user holds **only from a group** (AT-009)  | Refused: change the group in Microsoft instead                                 |
| Removing a direct copy the user also holds from a group (OPT-004) | Warning: the user stays licensed, and no seat is freed                         |
| Assigning with no free seat, counting the request's other lines   | Refused                                                                        |
| Assigning to a user with no usage location (Microsoft needs one)  | Refused: set it in Microsoft first                                             |
| Removing from a disabled account (OPT-003)                        | Warning: the mailbox can be lost after removal, and Unyzo can't see legal hold |
| Microsoft's state differs from the last sync                      | Warning, showing what changed                                                  |
| Write access isn't allowed, or no longer is                       | The whole request is refused                                                   |

The dry run stores what it saw for each user. Slice 5 reads Microsoft again just before writing and
refuses any line whose state differs (AT-013).

### Approval (D23, D35, D37)

- **Who:** someone with `license.action.approve`, which is never grantable, so only the customer's own
  staff approve (D35), and never the person who asked (D23).
- **What they approve:** the lines that passed. Refused lines are shown and left out. Approving needs a
  dry run from the last 24 hours, so the approver sees current evidence; otherwise they run it again.
- **Rejecting** needs a note. The requester, or anyone who can approve, can cancel before it runs.
- **An approval lasts 14 days** (D37). Then it expires, and the request needs a new dry run and
  approval. Expiry follows from the date, not from anyone's action.

| Status            | Meaning                                                                   |
| ----------------- | ------------------------------------------------------------------------- |
| Awaiting approval | Dry run done, and at least one line passed                                |
| Refused           | Every line was refused, so there's nothing to approve                     |
| Approved          | Waiting to be run (slice 5), until the approval expires                   |
| Expired           | The approval lapsed. Still open: run the dry run again for a new approval |
| Rejected          | An approver said no, with a note                                          |
| Cancelled         | Withdrawn before it ran                                                   |

### Audit

Every step goes in the customer's audit log, through the grant where there is one: write access allowed
or found removed, request created, dry run, approved, rejected and cancelled. Expiry isn't an action,
so it isn't recorded as one.

### Screens

- **Connections:** write access status, **Allow license changes**, and why changes are unavailable.
- **Changes** (a new page): requests awaiting approval, approved, and closed.
- **A request:** each user, the change, its check result and reasons, then Approve, Reject, Run the dry
  run again, or Cancel.
- **Optimize:** **Request change** on approved recommendations. **Users:** start a request by hand.

### Not in this slice

Any write to Microsoft, reading the result back, and marking recommendations applied (slice 5). Email
notifications. Groups (D24).

### Decisions for the owner

| #   | Decision                        | Confirmed by the owner on 2026-11-28                                             |
| --- | ------------------------------- | -------------------------------------------------------------------------------- |
| D35 | What may partner staff do?      | **Propose only.** Only the customer's own staff approve                          |
| D36 | Where does a request start?     | **Both:** from approved recommendations (OPT-002, 003, 004, 005, 009) or by hand |
| D37 | How long does an approval last? | **14 days,** then it expires and needs a new dry run and approval                |
| D38 | How big can a request be?       | **Up to 50 users,** one change each                                              |

## 11. Slice 5 design: running approved changes, checked in Microsoft

UNY-038. **The first slice that writes to a customer's tenant.** An approved request (slice 4,
ADR-026) runs only when a person starts it, one Microsoft call per user, each read back afterwards.
Decisions D39 to D42 were confirmed by the owner on 2026-11-28, and the owner approved this section
the same day. Subscription reconciliation (UNY-035) moves to its own slice (D42).

Built as designed below (ADR-027 has the details), with one addition and one gap. Added: **Close**
for a request that finished with failures, so its users can be asked for again. Not built: linking an
applied recommendation to its request on Optimize; it shows as applied, with a note.

### Starting a run (D39)

- **Run** appears on an approved request, for someone with `license.action.execute` (the IT admin
  role). It isn't grantable, so partner staff never run changes. The runner may be anyone with the
  permission, including the requester: the four eyes are the requester and the approver (D23).
- **Refused** when the approval has expired (D37), or write access is no longer allowed: the actions
  app's permission is checked again from a fresh token first (ADR-026).
- Starting queues the lines that passed the dry run; refused lines are skipped and stay as they were.
  The request becomes **Running**, and the run is audited with who started it.

### Each user, in the worker

The worker runs the lines one at a time per tenant, in order, holding a lease like syncs do (ADR-011),
so a crashed worker's line is picked up again. For each user:

1. **Read Microsoft now** with the read-only app. If the user's licenses differ from what the dry run
   saw, the line **fails without writing**: something changed after approval (AT-013).
2. **Already done?** If Microsoft already shows the requested change (for example, a previous attempt
   wrote it and then crashed), nothing is written: go to step 4. This is what makes a repeat safe
   (AT-014), since Microsoft documents no idempotency for this call.
3. **Write once**, with the actions app: `POST /users/{id}/assignLicense` with `addLicenses` and
   `removeLicenses` together, so a swap can't half-apply. Before calling, the line is marked as
   writing, so a crash mid-call is known.
   - Microsoft refuses it (a 400, such as no seat left): the line **fails**, with Microsoft's code.
   - Throttled (429): wait as Microsoft asks and try the same call again: it wasn't applied.
   - No answer, a timeout or a 5xx: the outcome is **unknown**. Nothing is retried blindly: step 4
     decides (AT-015, DON'T 15).
4. **Read back.** Only when Microsoft shows the change is the line **done**, and its recommendation
   marked applied (D41), recorded as an ordinary review step by the runner. If not, the line fails
   with what Microsoft shows.

A failed line doesn't stop the others (D40). Each line's outcome, and Microsoft's error code if any,
goes in the customer's audit log, under the person who started the run.

### When it finishes

| Request status | Meaning                                            |
| -------------- | -------------------------------------------------- |
| Running        | Lines are queued or being written                  |
| Completed      | Every line that ran is done and shown in Microsoft |
| Partly done    | Some lines are done, some failed                   |
| Failed         | No line got done                                   |

**Retry failed lines** (by someone with `license.action.execute`) queues the failed lines again,
always starting at step 1, so a retry never writes over a change made since. A retried line still
needs the approval to be unexpired. Closing a finished request frees its users for new requests.

### Screens

- **A request:** **Run** with a confirmation saying exactly how many users change in Microsoft; while
  running, each line's progress; afterwards each line's outcome, and **Retry failed lines**.
- **Changes:** a **Running** and **Finished** group.
- **Optimize:** recommendations applied through a run show as applied, with the request linked.

### Tests and the live check

Against the fake Microsoft, which gains `assignLicense` with seats, group-only refusals, throttling,
timeouts after applying and timeouts before applying. Deliberate breaks as usual, especially for
blind retries and writes after a change. The live check against a tenant that allows changes stays
slice 7 (section 4).

### Not in this slice

Subscription reconciliation (UNY-035, D42: its own slice next). Scheduling a run for later. Changing
groups (D24). Email notifications.

### Decisions for the owner

| #   | Decision                               | Confirmed by the owner on 2026-11-28                                         |
| --- | -------------------------------------- | ---------------------------------------------------------------------------- |
| D39 | Who starts an approved request?        | **A person with `license.action.execute` clicks Run.** Approval never writes |
| D40 | One user fails: what about the others? | **They go ahead.** A failed line is retried only after reading Microsoft     |
| D41 | When is a recommendation applied?      | **When Microsoft shows the change** on reading it back                       |
| D42 | Subscription reconciliation (UNY-035)? | **Its own slice,** right after this one                                      |

## 12. Slice 5b design: subscription reconciliation

UNY-035, split from slice 5 (D42). **Read only:** Unyzo lists where Microsoft and its own records
disagree, for a person to resolve. It never orders, cancels or changes seats. Decisions D43 to D46
were confirmed by the owner on 2026-11-29, and the owner approved this section the same day. Built
as designed below; ADR-028 has the details.

### What it compares (D43)

For the connection's latest complete sync, each difference is one item, with the figures on both
sides:

| Check                        | A difference when                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------- |
| Term end differs             | The term end entered in Unyzo isn't the date Microsoft shows for the next renewal                       |
| No terms                     | A paid (not trial) subscription has no terms, so its notice deadline is unknown                         |
| Reduction not made           | The decision is to reduce to N seats, Microsoft still shows more, and renewal is within 30 days or past |
| Cancellation not made        | The decision is to cancel, and Microsoft still shows it enabled, within 30 days of renewal or after it  |
| Seats don't add up           | A license's subscriptions total a different number of seats than Microsoft lists as bought for it       |
| Needs attention in Microsoft | A subscription is in warning or suspended, or a trial ends within 30 days                               |
| No price                     | A license with paid seats has no price in the price book, so its cost is unknown                        |
| Seats freed, still bought    | Seats freed by Unyzo's own completed license changes are still bought and unassigned                    |

"Seats freed, still bought" counts the licenses removed by done lines of completed or partly done
requests (ADR-027) since the last renewal, against the seats now unassigned, and points at the renewal
decision as the place to act.

### Working it out (D45)

Live, each time the page or API is asked, from the latest sync and Unyzo's records: never stored, so
never stale. A connection without a complete sync says so instead.

### Marking an item (D44)

- Someone with `renewal.manage` marks an item **Resolved** (fixed somewhere) or **Expected** (it's
  fine as it is), with a note. Marked items are hidden by default, and can be shown.
- A mark is tied to the figures it was made against. When they change, the item comes back unmarked,
  so a mark never hides a new problem. Each mark is audited.

### Who (D46)

`contract.read` sees the list, including partner staff granted it. Only `renewal.manage`, which no
grant carries, marks items, so only the customer's own people decide.

### Screens

A **Reconciliation** section on Renewals: the items grouped by check, each with Microsoft's figure,
Unyzo's figure, a link to where it's fixed (terms, decision or price book), and Resolved or Expected.
The overview shows how many items are open.

### Not in this slice

Ordering or cancelling seats (never, in Phase 3). Partner Center data. Email alerts. A history of
differences over time (D45).

### Decisions for the owner

| #   | Decision               | Confirmed by the owner on 2026-11-29                                                               |
| --- | ---------------------- | -------------------------------------------------------------------------------------------------- |
| D43 | Which differences?     | **All four groups:** dates and terms, decisions not made, seats and status, prices and freed seats |
| D44 | How is one dealt with? | **Marked Resolved or Expected, with a note.** It returns if its figures change                     |
| D45 | When is it worked out? | **Live, when asked.** Only the marks are stored                                                    |
| D46 | Who sees and marks it? | **`contract.read` sees, `renewal.manage` marks:** the customer's own people decide                 |

## 13. Offboarding design (the product plan's IT automation)

The owner chose the Master Product Plan's order (section 8): onboarding and offboarding come after
license changes. **Offboarding comes first** (D47); onboarding (create the account, assign licenses,
add to groups) is the next slice. Not in the PRD: this follows the product plan's automation library.
Decisions D47 to D50 were confirmed by the owner on 2026-11-29, and the owner approved this
section the same day. Built as designed below; ADR-029 has the details. One addition: finding a
leaver needs only `offboarding.request`, so the HR role can ask without reading licenses.

### Microsoft facts this relies on

Checked against Microsoft's documentation on 2026-11-29. To be confirmed in a live session.

| Step                                             | How                                              | Permission (application)                          | Notes                                                                                                                                   |
| ------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Block sign-in                                    | `PATCH /users/{id}` with `accountEnabled: false` | `User.EnableDisableAccount.All` + `User.Read.All` | For an **administrator** account the app would also need a privileged admin role: Unyzo doesn't take one, so admins are blocked by hand |
| Revoke sessions                                  | `POST /users/{id}/revokeSignInSessions`          | `User.RevokeSessions.All`                         | Takes a few minutes; access tokens already issued last until they expire                                                                |
| Mailbox size                                     | The mailbox usage report                         | `Reports.Read.All` (already requested)            | Over 50 GB, a shared mailbox needs a license                                                                                            |
| Convert to shared, delegate, holds and retention | Exchange Online PowerShell only                  | Not in Graph                                      | A person does these, from Unyzo's checklist (D48)                                                                                       |

The two write permissions join the separate actions app (D22, ADR-026), so a customer that allowed
license changes consents again to add them, and one that didn't is never asked for more than it uses.

### The flow (D49, D50)

1. **Request.** Someone with the new `offboarding.request` permission picks the leaver, a last day
   and the manager to receive their mailbox and files, with a reason. That's an IT admin, or a new
   **HR requester** role that can do nothing else. It's grantable, so a customer may let partner staff
   ask.
2. **Approval.** Someone with `offboarding.approve` (owners; never grantable), never the requester,
   approves. Like license changes (D23, D35).
3. **Cut off access** on or after the last day, started by someone with `license.action.execute`, in
   the worker, one checked step at a time as in ADR-027: block sign-in, then revoke sessions, each read
   back. An administrator, or a refusal from Microsoft, turns that step into a checklist item instead.
4. **Checklist (D48).** Unyzo shows each Exchange and OneDrive step with exact instructions, and the
   facts it can see (mailbox size from the last report, the licenses held). A person ticks each one
   done or not needed, with a note:
   - legal hold and retention checked, and what was found
   - mailbox converted to shared, or not needed
   - mailbox access given to the manager
   - OneDrive files preserved and handed over
5. **Licenses (D50).** Only when the checklist confirms holds and retention does Unyzo create a
   license change request for the leaver's direct licenses: the usual dry run, approval and run
   (ADR-026, ADR-027). Offboarding itself never changes licenses.
6. **Report.** When everything is done, a completion report: who asked, approved and did each step,
   when, the notes, and the license change. Audited throughout.

### Statuses

Requested, approved, access cut off, checklist done, licenses requested, completed. It can be
cancelled before access is cut off; after that, only finished.

### Screens

A **Leavers** page: requests and their progress; a request page with each step, its evidence and its
checklist; and the completion report, printable as the assessment report is.

### Not in this slice

Onboarding (the next slice). Automating Exchange (D48). Deleting accounts: never automatic.
Scheduling at a future time beyond "on or after the last day". HR system integrations.

### Decisions for the owner

| #   | Decision                                   | Confirmed by the owner on 2026-11-29                                                                |
| --- | ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| D47 | What first?                                | **Offboarding,** then onboarding                                                                    |
| D48 | Exchange-only steps?                       | **A checklist a person confirms,** with instructions. No Exchange PowerShell access                 |
| D49 | Who asks and approves?                     | **Like license changes:** `offboarding.request` (IT admin or a new HR role) asks, an owner approves |
| D50 | When are the leaver's licenses taken back? | **Through a license change,** once holds and retention are confirmed                                |
