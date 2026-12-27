# Tote lifecycle

Required sequence:

`inbound-ready -> product-linked -> outbound-ready -> in-transit -> received-for-packing -> offloaded-to-clean`

- POST /api/totes rejects with 409 if ANY unfinished cycle exists for that physical tote, regardless of product links. Historical closed cycles are preserved.
- Linking requires a product assignment and a non-blank destination, supplied explicitly or inherited from the assignment. Linking is allowed only before outbound.
- Outbound weight updates require product-linked or outbound-ready state, at least one product link, and a non-blank destination on EVERY link. Updating raw_kg also counts as outbound because it derives fish_kg.
- PATCH status enforces the sequence even when the caller supplies force. Product and destinations are checked for product-linked and subsequent states.
- POST complete only closes received-for-packing totes with product and destinations. It cannot be used to skip stages.
- Destination updates cannot clear the destination.
- Lifecycle writes run in a transaction and lock the physical tote inventory row, serializing concurrent requests for the same tote. HTTP success and station notifications follow commit.

## Manager status override

`PUT /api/totes/:id/cycles/:recordId/status` with `{ status, expected_status, reason }` lets a **management** user put a cycle in any state, forward or back, to send a tote to another station after something unexpected (a missed label, a station down). It is not a public route; stations keep using `PATCH /status`, which still enforces the sequence above.

- `reason` is required (max 255 characters). Every change is stored in `tote_status_overrides` (cycle, tote, from, to, reason, user, time). That table has no foreign key to `totes`, so the record survives if the cycle is deleted later. It is created by `ensureSchema` when the server starts.
- `expected_status` must match the stored state, or the request is refused with 409 (the cycle changed meanwhile).
- `empty` is not offered: it is not a cycle state.
- Moving to `product-linked`, `outbound-ready`, `in-transit` or `received-for-packing` still needs a product link with a destination on every link, because stations refuse a tote without one. Closing (`offloaded-to-clean`) does not.
- Reopening is refused while the same physical tote has another open cycle, so there is never more than one.

## Outbound source

`totes.outbound_source` records who last changed a cycle's outbound values: `machine` (the outbound station, which sends no `source`), `manual` (the **Manual capture** sheet on `outbound.html`, `source: "manual"`) or `dashboard` (the dashboard edit, `source: "dashboard"`). `PUT /api/totes/:id` refuses any other `source` with 400.

- The label changes only when an outbound value really changes. `fish_kg` is judged by `raw_kg` when `raw_kg` is sent, because the dashboard sends every field on save and re-saving recomputes `fish_kg`.
- Cycles recorded before the column existed stay `NULL` (source unknown). The column is added by `ensureSchema` at startup.
- Manual capture records only `ice_out_kg` and `water_out_kg` (whole kilos) with the same rules as the machine: a product-linked or outbound-ready tote with a destination on every link; it moves to outbound-ready.

## Inbound source

`totes.inbound_source` records who created a cycle:
- `machine`: the inbound station, which sends no `source`.
- `manual`: the **Add tote by hand** sheet on `inbound.html`, which sends `source: "manual"`.

`POST /api/totes` refuses any other `source` with 400. A cycle added by hand follows the same rules as the machine: the tote must be in `tote_assets`, it must be `active`, and it must have no unfinished cycle. It starts at `inbound-ready`. `ensureSchema` adds the column; older cycles stay `NULL`.

Existing inconsistent records are not automatically repaired. In particular, an older unfinished cycle blocks reuse even if a more recent cycle is closed. Resolve such records with an audited operational decision; do not delete history or mark it complete merely to bypass the check.

Regression checks (Node.js with node:test support):

`node --test test/lifecycle.test.js`

Tests exercise route handlers with a simulated database; they do not mutate production data or replace MySQL concurrency testing.
