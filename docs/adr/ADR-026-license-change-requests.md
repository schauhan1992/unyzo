# ADR-026: License change requests, dry runs and approvals

- **Status:** Accepted for Phase 3 slice 4 (UNY-036, 037). Decisions D35 to D38 confirmed by the owner
  on 2026-11-28. Tested against the database, the API and a fake Microsoft; not yet against a real
  tenant.
- **Date:** 2026-11-28
- **PRD references:** Sections 6.1 and 6.2 (consent and permissions), 8 (`/v1/action-requests`),
  DO 12, 27 and 29, DON'T 04, 08 and 15, AT-009, AT-013, AT-016
- **Plan:** `docs/plans/phase-3-msp-and-actions.md`, section 10
- **Builds on:** ADR-009 (the read-only app), ADR-020 (reviewing recommendations), ADR-023 (the
  permission list), ADR-024 (grants)

## Decisions

### Write access is a separate app and a separate consent (D22)

A second app registration, the actions app, holds the only write permission Unyzo uses,
`LicenseAssignment.ReadWrite.All`. Its credentials (`MICROSOFT_ACTIONS_CLIENT_ID`,
`MICROSOFT_ACTIONS_CLIENT_SECRET`) are optional and must not be the inventory app's.

Someone with `connection.authorize`, signed in from the connected tenant, starts admin consent from the
Connections page. The callback's state is an HMAC over the organization, the person and the connection.
Unyzo then **checks the permission without calling anything**: it asks Microsoft for a fresh
actions-app token for the tenant and reads the `roles` claim. A token for another tenant is refused.

`provider_connections.write_access` is `NONE`, `ALLOWED` or `REMOVED`. The check repeats at every dry
run; when the permission is gone, the connection becomes `REMOVED` and the audit log says so.

### A request, its lines, and one open request per user (D24, D38)

`license_change_requests` holds the reason, who asked, the grant and partner when partner staff asked,
and the decisions. `license_change_lines` holds up to 50 users, each with one change:

| Change | Lines carry                              | Slice 5's Microsoft call                 |
| ------ | ---------------------------------------- | ---------------------------------------- |
| REMOVE | One or more licenses to remove           | `assignLicense` with `removeLicenses`    |
| ASSIGN | One license to add                       | `assignLicense` with `addLicenses`       |
| SWAP   | One to remove and a different one to add | Both in one call, so it can't half-apply |

REMOVE takes several licenses because OPT-002 and OPT-003 concern a user, not a license: the request
removes every license the user holds **directly**, in one call. Each change is still one call per
user.

A partial unique index allows a user in only one open request (awaiting approval, refused, approved or
expired), across everyone's requests, so two requests can't change one user in different ways.

### From recommendations or by hand (D36)

Only approved recommendations for users of the chosen connection: OPT-002 and OPT-003 remove every
direct license, OPT-004 the direct copy, OPT-005 swaps to the downgrade catalog's smaller plan and
OPT-009 to the usage profile's. By hand: a user and a license from the connection's last sync. The web
offers one user at a time from the Users page; the API takes up to 50.

### The dry run

Microsoft is read **outside** any database transaction, then the results are saved only if the request
hasn't changed meanwhile. In order:

1. Write access: not set up, not allowed, or found removed refuses every line, and nothing else is read.
2. Seats per license now (`/subscribedSkus`), with the read-only app.
3. Each user now (`/users/{id}` with `licenseAssignmentStates` and `usageLocation`).

Refusing reasons: `USER_NOT_FOUND`, `NOT_HELD`, `GROUP_ONLY` (AT-009), `ALREADY_HELD`, `NO_FREE_SEAT`
(counting the request's earlier lines), `NO_USAGE_LOCATION`, `WRITE_ACCESS_NOT_ALLOWED`,
`WRITE_ACCESS_NOT_SET_UP`, `COULD_NOT_CHECK`. Warnings: `ALSO_FROM_GROUP`, `ACCOUNT_DISABLED`,
`CHANGED_SINCE_SYNC`. A Microsoft failure refuses the line rather than guessing (DON'T 15).

What Microsoft showed is stored on each line (`observed`), for slice 5 to compare just before writing
(AT-013). A request with any line that passed awaits approval; otherwise it's refused.

### Approval, rejection, cancelling (D23, D35, D37)

- **Approve:** `license.action.approve`, which no grant can carry, so only the customer's own staff
  approve (D35). Never the requester (D23), enforced in the API and by a database constraint. Needs a dry
  run from the last 24 hours. Approves the lines that passed, for 14 days (D37); the database allows no
  longer.
- **Expiry** is computed from the date when read, not by a job, so no person is recorded as expiring
  it. An expired request is still open: a new dry run returns it for a new approval, or it's cancelled.
- **Reject:** an approver other than the requester, with a note.
- **Cancel:** the requester, or anyone who can approve. Closing a request frees its users.

### Partners see only their own partner's requests (AT-016)

Row-level security: someone acting through a grant sees only requests made through that grant's
partner, never the customer's own or another partner's. Requests and lines record the grant and the
partner, as the audit log does.

## Consequences

- **Nothing writes to Microsoft yet.** Slice 5 adds execution: one call per line, idempotent, read back
  afterwards, and refused if Microsoft differs from `observed`.
- **Every dry run reads Microsoft once per user**, up to 50 calls, plus one for seats. Throttling is
  handled by the Graph client's retries.
- **The actions app must be registered** before anyone can allow changes; until then the Connections
  page says so and every dry run refuses with `WRITE_ACCESS_NOT_SET_UP`.
