# ADR-015: Subscriptions, contract terms and the price book

- **Status:** Accepted for Phase 2 slice 2 (UNY-022, UNY-023). Tested against a fake Microsoft built
  from the documentation. Not yet seen live.
- **Date:** 2026-11-09
- **PRD references:** Sections 5 (commercial tables), 6.2, 7 (OPT-006, OPT-007), DO 17, DON'T 06,
  07 and 16
- **Plan:** `docs/plans/phase-2-optimization.md`, decisions D10 and D11
- **Builds on:** ADR-010 and ADR-014 (sync stages and optional data)

## Decisions

### Subscriptions from Microsoft, as a sync stage (D10)

`GET /directory/subscriptions` gives each subscription's ID, product, status, trial flag, licenses and
`nextLifecycleDateTime`: when it moves to its next status if not renewed. It needs
`Organization.Read.All` (application), which reverses Phase 1's D4 now that a feature needs it.

It runs as the `SUBSCRIPTIONS` stage, after licenses. Results are stored per run in
`commercial_subscriptions`, like the rest of the snapshot. As with activity (ADR-014), the permission is
optional: a missing permission or an unavailable response is recorded as `subscriptions_status`, and
the sync completes. Connections offers **Update permissions**. Paging is followed if Microsoft sends it,
on the same resource only.

### Terms and prices are entered in Unyzo (D11)

Microsoft doesn't provide prices or commitment terms through Graph, so they're entered by people with
`renewal.manage` (the business owner) and read with `contract.read`.

- **Terms**, per subscription: commitment (monthly, annual or three years), billing frequency, an
  optional term end that overrides Microsoft's date, and a notice period in days. They are keyed by
  Microsoft's subscription ID, so they survive every sync. A version number prevents lost updates:
  the first save sends no version, and each later save sends the version it read. A stale save gets
  `409 VERSION_CONFLICT`.
- **Prices**, per product: a monthly price per license, in the organization's own currency, from a date
  until the next price for the same product. One price per product and day, so periods can't overlap.
  Future prices are stored, and apply from their date.
- **Every change is audited**, with the old and new values.

### Money is exact

- Stored as `numeric(14, 4)`.
- Computed in Postgres, such as price × licenses, and returned as text.
- Validated as decimal strings at the API, such as `"1234.50"`, up to 4 decimal places.
- A JSON number for an amount is refused. No amount is ever parsed into a JavaScript number, in the API
  or the web app, which formats amounts by text alone (DON'T 16).

### What the screen shows

For each subscription: licenses, the term's end (entered or Microsoft's, labeled), the **decide-by**
date (term end minus notice), today's price, and the monthly cost estimate. Costs are labeled as
estimates from the price book, not invoices. Phase 2's savings (slice 4) build on these, and stay
conservative: an annual or three-year commitment can't be reduced until its term ends (DON'T 07).

## Consequences

- **Prices are only as good as what's typed in.** Each amount shows its price and its start date.
- **One currency per organization.** Prices are in the organization's currency. Converting currencies
  is out of scope.
- **To confirm live:** the subscription fields and dates against a real tenant, including trials and
  partner-created subscriptions.
