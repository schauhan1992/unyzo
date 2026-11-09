# ADR-014: User activity from Microsoft 365 usage reports

- **Status:** Accepted for Phase 2 slice 1 (UNY-021). Tested against a fake Microsoft built from the
  documentation. Not yet seen live.
- **Date:** 2026-11-09
- **PRD references:** Sections 6.2 ("activity reports may be delayed, anonymized or absent"), 7
  (OPT-002, OPT-008), DON'T 04 and 09, AT-010
- **Plan:** `docs/plans/phase-2-optimization.md`, decision D9
- **Builds on:** ADR-009 (connections), ADR-010 and ADR-011 (sync runs and snapshots)

## Decisions

### Source: the Office 365 active user detail report

`GET /reports/getOffice365ActiveUserDetail(period='D180')` gives, per user principal name, the last
activity date in Exchange, OneDrive, SharePoint, Teams, Yammer and Skype for Business, and the
report's refresh date. D180 is the longest period, so 30, 60 and 90 days of inactivity can be told
apart. It needs `Reports.Read.All` (application), and works on any tenant. Sign-in activity needs Entra
ID P1 or P2, so it's left for later (D9).

### A stage of the sync, stored with the snapshot

Activity is read after users, as the `ACTIVITY` stage, and stored per run in
`user_activity_snapshots`, like licenses and users (ADR-010, ADR-011). A run that never completes
never shows its activity. A crash or retry resumes at the activity stage.

### Activity is secondary, and its absence is explained

Each run records an `activity_status`:

| Status               | Meaning                                                                                    |
| -------------------- | ------------------------------------------------------------------------------------------ |
| `AVAILABLE`          | Report rows matched to users. The report's date and the counts are recorded                |
| `CONCEALED`          | The tenant hides names in reports (Microsoft's default), so no row can be matched (AT-010) |
| `PERMISSION_MISSING` | `Reports.Read.All` isn't granted                                                           |
| `UNAVAILABLE`        | Microsoft couldn't provide the report, after the run's retries                             |

None of these fails the sync or degrades the connection: the inventory is complete without activity.
A transient failure is retried with the run, from the activity stage, until the run's last attempt.
Lost consent still fails the run, as for every stage.

For each user, the API distinguishes three cases. Rules in later slices must keep them apart (DON'T 09):

- **A date:** the user's last activity in that workload.
- **Listed with no date:** the report includes the user, with no activity in its 180 days. This is
  evidence.
- **Not in the report:** no evidence either way.

### Matching by name, safely

The report has no object IDs, only user principal names. Rows are matched to the same run's users by
principal name, ignoring case. A name without an `@` is a concealed one: counted, never matched or
guessed. Deleted users are skipped. Rows matching nobody are counted, not stored.

### Following the download

Graph answers with a `302` to a short-lived, pre-authenticated download link. Unyzo follows it only to
`https://reports.office.com`, the host Microsoft documents, with no credentials or unusual port in the
address, and **without its access token**, which the link doesn't need. Any other host is refused,
without a request to it. Downloads above 100 MB are refused.

### The optional permission

`Reports.Read.All` is optional: connecting checks only the two inventory permissions, so existing
connections keep working. A connection without it shows "Update permissions" on the Connections page,
which reruns consent. The inventory app registration should request all three (`REQUESTED_PERMISSIONS`).

## Consequences

- **To confirm live:** the download host, the column names, and how a concealed name looks. These come
  from Microsoft's documentation and community reports, not yet from a real tenant with activity.
- **Up to about 48 hours old:** every screen shows the report's date, not the sync's.
- **A renamed user** is matched by their current principal name, which is what both the report and the
  snapshot hold.
