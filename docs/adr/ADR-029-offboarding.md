# ADR-029: Offboarding

- **Status:** Accepted for the first IT automation slice (the Master Product Plan's lifecycle
  automation, plan section 13). Decisions D47 to D50 confirmed by the owner on 2026-11-29. Tested
  against the database and a fake Microsoft; not yet against a real tenant.
- **Date:** 2026-11-29
- **References:** the Master Product Plan's automation library (employee offboarding, and "never
  remove licenses or delete accounts before validating retention, legal hold, mailbox size and
  applicable licensing requirements"); DO 29; AT-013 to AT-016 by analogy
- **Plan:** `docs/plans/phase-3-msp-and-actions.md`, section 13
- **Builds on:** ADR-024 (grants), ADR-026 (write consent, change requests), ADR-027 (running changes)

## Decisions

### Offboarding first; onboarding next (D47)

Leavers carry the most risk: access left open, licenses wasted, data lost. Onboarding follows.

### Who asks and who approves (D49)

Two new permissions: `offboarding.request` (owners, IT admins, and a new **`hr_requester`** role that
holds nothing else but `org.read`) and `offboarding.approve` (owners). A customer may grant
`offboarding.request` to partner staff; approving is never grantable. Never approved by the person
who asked, enforced in the API and by a database constraint. Partner staff see only requests made
through their own partner (row-level security, as for license changes).

`GET /v1/offboarding/people` lets someone with `offboarding.request` find a person by name or email
without reading licenses or connections, so the HR role can ask. One offboarding per person at a time.

### Cutting off access, checked (Microsoft facts checked 2026-11-29)

On or after the last day, someone with `license.action.execute` starts it. Two steps run in the
worker (`OffboardingEngine`), one at a time per connection, in order, with ADR-027's leases and
claim checks:

| Step            | Call (actions app)                              | Permission                                        | Read back (inventory app)                     |
| --------------- | ----------------------------------------------- | ------------------------------------------------- | --------------------------------------------- |
| Block sign-in   | `PATCH /users/{id}` `{ accountEnabled: false }` | `User.EnableDisableAccount.All` + `User.Read.All` | `accountEnabled` is false                     |
| Revoke sessions | `POST /users/{id}/revokeSignInSessions`         | `User.RevokeSessions.All`                         | `signInSessionsValidFromDateTime` after start |

Both are safe to repeat, so a throttled, unanswered or failed call is queued again and reread; a step
already shown in Microsoft writes nothing. `GraphClient.patch` shares `post`'s rules and accepts
Microsoft's empty 204.

**What Unyzo may not do becomes a person's job.** Microsoft requires a privileged admin role for an
app to block an administrator; Unyzo doesn't take one. A refusal (403) turns the step into a checklist
item saying why (`NOT_PERMITTED`). So does a missing actions app, write access not allowed, or the
offboarding permissions not granted, checked from a fresh token before starting; then nothing is
called at all.

The three permissions are part of the actions app (`CAPABILITIES.offboarding`), so customers who
allowed license changes approve again to add them. `User.Read.All` is in both apps: Microsoft needs it
alongside the write permission in the same app.

### The checklist (D48)

Converting the mailbox to shared, giving the manager mailbox access, and checking legal hold and
retention are only possible through Exchange Online PowerShell or Purview, which Unyzo doesn't use.
Each is a checklist step with exact instructions; a person with `license.action.execute` records Done
or Not needed with a note. **Holds and retention are never "not needed".** The worker's own steps,
when they became manual, are confirmed the same way and keep the reason they needed a person.

### Licenses, then complete (D50)

Only when every step is done or not needed does "take back licenses" create a license change request
removing the leaver's **direct** licenses (from the last sync), through the existing dry run, approval
and run. Group copies stay with their group. Offboarding then completes, linking the request; with no
direct licenses, it completes with none.

### Statuses and audit

`REQUESTED` → `APPROVED` → `CUTTING_OFF` → `CHECKLIST` → `COMPLETED`, or `REJECTED` / `CANCELLED`
before access is cut off. Every step is audited in the customer's log, notes kept out of metadata.

## Consequences

- **Exchange and OneDrive steps are manual** until a later decision to use Exchange Online's own
  interfaces.
- **Revoking sessions isn't instant:** access tokens already issued last until they expire, as
  Microsoft documents.
- **Deleting accounts is never automatic.**
- **Onboarding** (create the account, licenses and groups) is the next slice.
