# Updates apply to existing data, too

## What this means for the owner

You should not need to delete and recreate a receipt, customer, page or ad to
get an updated feature. The application reads supported older formats using
current rules. A server update can now tell an already-open application that
unchanged records need refreshing. Actual repairs also appear in normal sync.

This does not manufacture information never saved in the first place. Unknown
historical cash, exchange rates, creators and refund funding cannot be safely
guessed. Those cases require review. Closed accounting periods remain protected.
No production records were accessed or changed to develop these improvements.

## Current compatibility paths

- `server/financial_compatibility.py` recalculates derived customer debt and
  company-funding summaries from existing canonical amounts/allocations. It is
  used at the shared response boundary for list, detail, bootstrap, sync and
  financial action responses. Raw stored money and historical baselines are
  not rewritten by a read. Locked company-coverage validation uses the same
  outstanding calculation, so the displayed amount can actually be used.
- `server/backfills.py` retains the narrowly scoped existing startup repairs.
  Each actual change now advances both modification cursors monotonically;
  rerunning a completed repair changes nothing. Creation attribution and
  saved media remain intact. Closed-period rows are not written.
- `server/meta_ads.py` retries old failed archive markers when the image data
  is missing, refreshes signed page-image URLs until a copy exists, and resolves
  supported legacy page-name placeholders. Saved uploads, real names and
  customer ownership are preserved; network access and permissions are still
  required to retrieve missing media.
- An ad's next Meta sync clears a Meta end time stored as Meta's zero time
  (1 Jan 1970, which means "no end date"). An imported draft still waiting for
  completion that took 1 Jan 1970 as its end date gets end = start again, as
  an import of an ad with no end stores it. Its start date and a completed
  ad's dates are never changed.
- A Studio request's Meta results row that an older results sync (before
  2026-11-16) ended on Meta's zero time is read as not ended: the zero time
  counts as no end, and the delivery end, the 48-hour final read, the drift
  watch and the never-delivered mark that sync stamped from it are unknown. The
  next results sync pass reads such a row again although its reads had
  stopped, and works them out from what Meta says now. The request's own money
  fields are not changed.
- `server/legacy_lyd_debt.py` handles an old unpaid ad whose debt on a receipt
  is recorded only in dinars (`dueAmountToUseLYD`) with no exchange rate the
  server trusts. Every reader counts that figure as $0, so the stop, relink, an
  ordinary edit, the unsettle and a generic rate edit refuse (409) instead of
  erasing or silently pricing it. `POST /api/ads/{id}/legacy-lyd-debt` quotes and
  then commits one audited step: a person types the rate and the figure becomes
  one dollar row capped at the ad's unfunded spend, or it is released when
  nothing of it can be owed (receipt canceled, spend already funded) or when an
  Admin, or a user who can edit both ads and receipts, records why it cannot be
  booked. Company coverage of that receipt which no ad holds (receipt coverage
  could not see the unpriced figure) pays its share first, as the ad's company
  row with its own ledger line, as it did for an ad priced all along; the whole
  dollar row, company share included, must still fit what the receipt has
  left. A receipt cancel clears it, and customer-level company coverage leaves
  it out until it is priced. An edit that marks the ad Paid or Won't Pay
  settles or writes off the whole debt, so it clears the figure too; no edit
  turns a dinar figure no reader counts (one an older edit left on a Paid or
  Won't Pay ad, or detached from its receipt) back into money at the rate it
  copies from a receipt, or into a live debt again: it is cleared instead.
  A stop made before 2026-07-23 that froze such a debt in dollars left
  the dinar figure behind as a harmless twin; a settle, delivery completion or
  receipt coverage that consumes that frozen share drops the twin too. On the
  server, the route, an edit, a receipt cancel and these twin drops keep the
  figure in the ad's edit history (an "Old LYD Debt" change; a cancel or a twin
  drop also names its cause). The route, an edit and a receipt cancel also
  write a `legacyLydDebt` audit row, never auto-deleted; a twin drop writes
  none, because it releases no debt (the stop baseline already holds it in
  dollars). These clearings leave no history entry: a delivery completion
  that books a Driver ad's unfunded spend from the collected cash (the
  settle's existing conversion, which records those dollars as paid funding),
  a re-stop or relink of a twin (its stop baseline already holds the debt in
  dollars), and, in local mode, a settle's twin drop. In local mode a receipt
  cancel (the receipt form's Canceled or Lost, or a driver's delivery cancel)
  releases the ads' due funding on the receipt as the server's does, clears
  the figure the same way and keeps the same history entry; the device's own
  audit log gets the release row.
- Frontend normalization runs on supported older records before rendering,
  using the existing persistence compatibility rules rather than a second
  independent financial migration system.

## Read-compatibility version contract

`GET /api/sync/watermarks` returns the existing visibility-scoped `watermarks`
and `dataCompatibilityVersion` from `server/data_compatibility.py`.

Version 2 publishes corrected owner visibility for Ads Studio drafts/revisions.
Older delta responses could incorrectly mark an owner's own private campaign
as a reviewer-only tombstone. Ownership now remains visible in both full and
delta reads; other reviewers still receive only redacted removal markers for
private revisions. This correction does not write or retimestamp stored rows.
If an open client already cached an incorrect deletion marker, use the app's
manual Sync/full reload after deployment to recover it. An ordinary version
refresh intentionally does not resurrect equal-version cached tombstones,
because old synthetic markers cannot reliably be distinguished from deletions.

When the version differs from the one successfully loaded by a session, the
client refreshes permitted records. It acknowledges the version only after a
successful refresh. Failed refreshes remain retryable. Same-version polls do
not repeatedly download every record. Older servers without the field keep
working. Permission boundaries, tombstones and newer local edits are preserved.

Increase this positive integer whenever new read rules change the meaning of
an unchanged stored row. Do not use it as a substitute for a database migration,
do not use the browser's clock as a server cursor, and do not persist a success
marker before refreshed data is safely applied. Deploy compatible server and
client bundles together; a pre-feature client needs a page/app reload once.

## Checklist for every future feature or bug fix

1. Identify the authoritative fields and every historical shape still supported.
   A missing field is not necessarily zero or false. Do not overwrite valid
   explicit values, original timestamps, owners, photos or unknown extension fields.
2. Prefer a pure, idempotent reader for derived information. Reuse it in the
   relevant display and action paths. Keep raw backups/history lossless.
3. If a stored repair is needed, prove it unambiguous, use bounded discovery,
   lock/re-read the full candidate before writing, respect period locks and
   publish modification cursors. Financial changes require an audit trail and
   separate approval for any new live-data repair workflow.
4. Add an old-format fixture by inserting raw data, not by using the modern
   create API. Test old/new, missing/explicit values, list/detail/sync, edit
   round-trip, media preservation, repeat-run idempotency and permissions.
   Test an older backup/encryption fixture when changing backup formats.
5. Bump the compatibility version when required; test failed/retried refresh
   and an unchanged old row. Do not replace real money with a guessed default.
6. Run `npm test`, `npm run test:e2e`, rebuild/sync web/native assets and run
   `npm run verify:mobile`. For transaction changes, also run the explicitly
   isolated PostgreSQL scenarios in CI. Deployment remains a separate step.

## Regression coverage

- `server/test_data_compatibility.py`: old raw rows through current responses,
  no read-time database writes, old photos/rates preserved, modification
  cursors, repeated backfills and closed-period controls.
- `server/test_financial_compatibility.py`: derived financial readers and old
  row edit/coverage action round-trips.
- `server/test_bug_hunt_unpriced_lyd_debt.py`: old LYD-only ad debts with no
  trusted rate, each case paired with the same ad priced at a real rate.
- `server/test_meta_legacy_compatibility.py`: old failed image archives and
  page placeholders, with all external responses mocked.
- `scripts/test-legacy-data.js`: legacy browser normalization and refresh rules.

These tests run in the ordinary test suite. They protect the cases explicitly
covered; no test framework can guarantee that every future code change is safe
without adding and reviewing tests for that change.
