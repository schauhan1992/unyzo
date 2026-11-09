# Microsoft 365 inventory: app setup and live checks

The inventory app reads a customer's licenses and users with read-only application permissions
(ADR-009). It is a separate app registration from sign-in (plan D5), so signing in never asks for
directory permissions.

## 1. Register the inventory app

In the [Microsoft Entra admin center](https://entra.microsoft.com), under **Entra ID → App
registrations**, choose **New registration**:

| Setting                 | Value                                                                          |
| ----------------------- | ------------------------------------------------------------------------------ |
| Name                    | `Unyzo Inventory (local)`, with a separate registration per environment        |
| Supported account types | Accounts in any organizational directory (multitenant)                         |
| Redirect URI            | Platform **Web**, value `http://localhost:3100/connections/microsoft/callback` |

Then:

1. **API permissions:** choose **Add a permission → Microsoft Graph → Application permissions**, and
   add exactly `LicenseAssignment.Read.All`, `User.Read.All`, `Reports.Read.All` and
   `Organization.Read.All`. Remove the delegated `User.Read` default. Don't add anything else: Unyzo
   never requests write permissions (PRD DON'T 04). `Reports.Read.All` is for user activity
   (ADR-014), and `Organization.Read.All` for subscriptions and renewal dates (ADR-015). Without
   either, everything else works and the screen says which permission is missing. To add one to an
   existing connection, add it here, then click **Update permissions** on the Connections page.
2. **Don't grant consent here.** Leave "Grant admin consent" alone: Unyzo's Connect button asks for it,
   which is the flow being tested.
3. **Implicit grant and ID tokens:** leave unticked. The inventory app never signs anyone in.
4. **Client secret:** under **Certificates & secrets**, create one with a short expiry, and copy the
   **Value** straight away. Never commit it.

## 2. Configure Unyzo

In your local `.env`, which git ignores:

```text
MICROSOFT_INVENTORY_CLIENT_ID=<the inventory app's Application (client) ID>
MICROSOFT_INVENTORY_CLIENT_SECRET=<its client secret value>
```

Both the API and the worker read these. Restart both after changing them.

Connections are behind the `microsoft_connect` feature flag, off by default (ADR-005). Turn it on for
the organization being tested, on the platform **Feature flags** page or with an organization
override.

## 3. Live checks

Sign in with a work account from the tenant being connected: a user can only connect their own tenant
(plan D2). Record the date, tenant and result of each check.

| #   | Check                                                                           | Expected result                                                 |
| --- | ------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 1   | Connect Microsoft 365, as a Global Administrator, and accept consent            | Back on Connections, "Connected", and a first sync queued       |
| 2   | Consent screen                                                                  | Lists only the two read-only permissions                        |
| 3   | First sync                                                                      | Completes. Licenses, users and assignments appear               |
| 4   | Licenses compared with **Billing → Licenses** in the Microsoft 365 admin center | Same products, purchased and assigned counts                    |
| 5   | Three users compared with **Users → Active users → Licenses and apps**          | Same licenses, and direct or group the same as the admin center |
| 6   | A group-assigned license, if the tenant has one                                 | Shown as inherited, with the group's ID                         |
| 7   | Sync now                                                                        | A second complete sync, same figures                            |
| 8   | Revoke one permission on the **enterprise app** (Permissions), then Sync now    | "Connected, with problems", and the last good data still shown  |
| 9   | Delete the Unyzo Inventory enterprise application in the tenant, then Sync now  | "Access removed in Microsoft", with the 30-day deletion date    |
| 10  | Reconnect                                                                       | Consent again, then "Connected" and a new sync                  |
| 11  | Disconnect                                                                      | "Disconnected", with the data kept until its deletion date      |
| 12  | CSV exports                                                                     | Both download and open in a spreadsheet with the same figures   |

### Results

2026-11-09, local registration, the same test tenant as sign-in (`*.onmicrosoft.com`), signed in as a
Global Administrator.

| #   | Result                                                                                      |
| --- | ------------------------------------------------------------------------------------------- |
| 1   | Pass, on the second try. The first refused one permission: see "Found in the live session"  |
| 2   | Seen by the owner                                                                           |
| 3   | Pass: completed in about a second. The tenant had no licenses and 1 user                    |
| 4–6 | Not run: the tenant has no licenses, and every trial asked for a credit card                |
| 7   | Pass: a second sync, same figures                                                           |
| 8   | Not shown: Microsoft kept issuing tokens with the revoked permission for several minutes    |
| 9   | Pass: sync failed NOT_CONSENTED; "Access removed in Microsoft", data kept until 9 December  |
| 10  | Pass, after Microsoft caught up (see below). Audited as connection.reconnected from REVOKED |
| 11  | Pass: "Disconnected", data kept; audited as connection.disconnected                         |
| 12  | Pass: both files downloaded; the users file held the real user and object ID                |

### Found in the live session

- **A token issued just before consent lacks the new permissions.** Right after admin consent,
  Microsoft can take minutes before app-only tokens carry the approved permissions. Unyzo cached that
  first token for up to an hour and only refreshed it after a 401, so connecting kept failing with
  "Some permissions were not approved". Fixed: after a 403 the Graph client gets a fresh token once
  and retries. A refusal now logs which permission was missing.
- **Microsoft's changes take minutes to reach tokens, in both directions.** Revoking a permission
  (check 8) didn't stop new tokens carrying it for several minutes. Reconnecting right after deleting
  the enterprise app was refused (`not_consented`) until Microsoft finished recreating it. Unyzo
  refused each time rather than connecting with partial access. The two consent error messages now
  say that a just-approved change can take a few minutes, and to try again shortly.
- **Consent follows the app registration.** Removing a permission from the app registration doesn't
  take back consent already given in a tenant, but the next consent grants only what the registration
  lists. In check 8 `User.Read.All` was removed from the registration, so reconnecting refused it
  (`missing=User.Read.All` in the log) until it was added back. To test a degraded connection,
  revoke the permission on the enterprise app's Permissions page instead.
- **Not covered live:** licenses, group-inherited licenses, and paging beyond one page, because the
  test tenant has one user and no licenses. These remain tested against Microsoft's documented
  responses only, and need a licensed tenant to confirm.
