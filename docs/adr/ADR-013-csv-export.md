# ADR-013: CSV export of licenses and users

- **Status:** Accepted for Phase 1 (plan D8: export after slice 4). Tested against a fake Microsoft
  only.
- **Date:** 2026-11-09
- **PRD references:** Section 2.1 (Licenses: "filters, exports"), section 9 (screen states)
- **Builds on:** ADR-008 (route contracts), ADR-011 (users list), ADR-012 (filters, inactive data)

## Decisions

### Two exports, from the last complete sync only

| Route                                       | File                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `GET /v1/connections/{id}/exports/licenses` | One row per product: purchased, expiring, suspended, locked out, assigned, available                   |
| `GET /v1/connections/{id}/exports/users`    | One row per license a user holds, with direct or group and the group ID. A user with none gets one row |

Both need `license.read`. The users export takes exactly the users list's filters (search, account,
licensed, source, license), so "Download" gives what the screen shows. There's nothing to export
before the first sync completes, or after an inactive connection's data is deleted (plan D7): the API
answers `409 NO_DATA`.

One row per license, not one row per user, so a spreadsheet can filter or pivot on any license
column without splitting cells.

### Safe to open in a spreadsheet

- **Formula injection:** names and other text come from the customer's directory, where anyone able to
  edit a display name controls them. A cell starting with `=`, `+`, `-`, `@`, a tab or a carriage
  return (or their full-width forms) gets a leading `'`, so the spreadsheet shows it as text instead of
  running it (OWASP "CSV injection"). Numbers are Unyzo's own, so a negative "available" stays a
  number.
- **Format:** RFC 4180 quoting, CRLF line ends, and a UTF-8 byte order mark, so Excel opens names in
  any script correctly.
- **File name:** `unyzo-users-20261109-1338Z.csv`, from the snapshot's time, so two exports of the
  same data have the same name.

### Streamed, and never partly complete without saying so

The users export reads 1,000 users at a time, by the same keyset as the list, and writes each batch
before reading the next. Writing waits while the client catches up. If the client goes away, the
export stops and its database transaction ends. If something fails after the file has started, the
connection is cut, so a partial file never looks complete.

Route contracts gain `produces: 'text/csv'`. The OpenAPI document describes the body as CSV, and the
JSON response check skips these routes. The handler streams the response itself.

### Audited, without the search text

Each export records `inventory.exported` with which export, the snapshot's run ID, the row or user
count, and the filters. The search text is recorded only as `searched: true`, because it may be a
person's name. Exports are recorded before any data is sent, so a failed audit means no file.

### The web app passes the file straight through

`/licenses/export` and `/users/export` in the web app call the API with the user's session and stream
the response on, with only the content type and file name, and `no-store` so neither the browser nor
anything in between caches it. A failure returns to the page with a reason it can show. The download
links are plain links, so they're never prefetched.

## Consequences

- **A long download holds one database connection** for as long as the client takes to read it. That
  is acceptable at Phase 1 sizes. If it matters later, exports can move to a background job that
  writes a file to storage.
- **No Excel format:** CSV opens in every spreadsheet program, and is simpler and safer to produce.
