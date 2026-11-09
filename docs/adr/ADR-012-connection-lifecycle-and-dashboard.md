# ADR-012: Connection lifecycle and the inventory dashboard

- **Status:** Accepted for Phase 1 slice 4 (UNY-019, UNY-020). Tested against a fake Microsoft only.
- **Date:** 2026-11-09
- **PRD references:** Sections 2.1 (Connect, Licenses), 6.3 (audit consent, reconnection and
  revocation), 9 (screen states), 11 (AT-004, AT-006)
- **Builds on:** ADR-009 (connections), ADR-010 (license sync), ADR-011 (users and assignments)
- **Plan:** `docs/plans/phase-1-microsoft-inventory.md`, decisions D7 and D8

## Decisions

### Disconnecting (UNY-020)

`POST /v1/connections/{id}/disconnect` (`connection.authorize`) sets the connection to
`DISCONNECTED`, cancels its queued syncs, and records `connection.disconnected` with the previous
status. A sync that is already running stops at its next page, because each page checks that the
connection is still live (ADR-011). Disconnecting an already disconnected connection changes nothing
and records nothing.

Disconnecting stops Unyzo using the tenant. It can't remove the customer's consent in Microsoft:
only the customer can do that, in their own tenant. The screen says so, and how.

### Reconnecting (UNY-020, AT-006)

Reconnecting is the same consent flow as connecting (ADR-009), so it gets the same protections: the
signed-in user's own tenant only (D2), and real reads to prove access. It reuses the connection row,
queues a sync, and records **`connection.reconnected`** with the status it recovered from, as PRD 6.3
requires. A tenant whose access is still removed in Microsoft can't be reconnected: verification
fails and nothing changes. The same flow repairs a `DEGRADED` connection with a missing permission.

Until the new sync completes, the previous snapshot stays on screen (ADR-010).

### Inactive data is deleted after 30 days (plan D7)

A connection is inactive when it is `DISCONNECTED` (in Unyzo) or `REVOKED` (in Microsoft).

- **When it became inactive:** `provider_connections.inactive_since`, kept by a database trigger on
  every status change, whichever code path makes it. It is cleared when the connection is live
  again. Moving between the two inactive states keeps the first time, so the 30 days don't restart.
  A check constraint keeps it in step with the status.
- **Until then:** the last snapshot stays visible, marked as disconnected or revoked, with the date
  it will be deleted (`dataDeletedAfter` in every connection response).
- **Then:** the worker's hourly housekeeping deletes every sync run of connections inactive for more
  than 30 days, and with them every license, user and assignment row. This runs even where the
  inventory app isn't configured, because it needs no Microsoft access. The connection row and its
  audit history stay.
- **Revoked access:** the same rule applies. A customer who removed Unyzo's access in Microsoft
  shouldn't have their directory data kept indefinitely.

### The dashboard (UNY-019)

`GET /v1/connections/{id}/summary` (`license.read`) totals the current snapshot: products, purchased,
assigned, available and over-assigned products, and users, disabled accounts, licensed users,
disabled accounts that still hold a license, users licensed through a group, and users with license
errors. Available counts only unassigned licenses: an over-assigned product doesn't reduce another
product's free licenses. These are inventory facts, not recommendations. Savings and
recommendations come in Phase 2.

The Overview page shows these to roles with `license.read`. Each total links to the matching
filtered list.

### Screen states (PRD section 9)

One `InventoryState` component gives the Overview, Licenses and Users screens the same states:

- **Freshness:** "As of …, from the last complete sync."
- **Disconnected or revoked:** a warning, with when the data will be deleted, or that it already was.
- **Partial failure:** the latest sync didn't complete, so the data shown is from the last one that did.
- **Stale data:** the last complete sync was more than two days ago.
- **First run:** the first sync hasn't finished.
- **No permission and no connection:** each screen has its own message.

### Search and filters (plan D8)

`GET /v1/connections/{id}/users` adds `q` (part of a name or user principal name, at least two
characters, ignoring case), `account` (enabled or disabled), `licensed` (yes or no) and `source`
(direct or from a group, combined with `skuId` when both are given). The search is plain text: `%`,
`_` and `\` match themselves. Every filter works with keyset paging. Export comes in its own slice.

Search terms appear in the page address, like any search. They are what the user typed, not data
Unyzo adds.

## Consequences

- **Search speed:** search scans one snapshot's users, which is fine at 50,000 users. A trigram index
  can come later if large tenants need it.
- **Not checked visually at phone width:** the layouts use wrapping and horizontal table scrolling,
  but no screenshot was taken at phone width in this slice.
