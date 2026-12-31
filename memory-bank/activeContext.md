# Active Context

> This file reflects CURRENT state only — no dated history. Overwrite it each time state
> changes; don't append. Full change history lives in `knowledge/history/engine_features.md`
> and `knowledge/history/bug_fixes.md`.

## Where things stand

**Deploys:** the API now deploys automatically from `main`, like the web (set up 2026-12-30; `AI_GUIDELINES.md` §12).
Migrations stay manual. The first automatic API build ran on 2026-12-31 (PR #98) and went live.

**Customer page formatting (branch `feat/customer-page-format`, web + api, no migration, live on merge):** see
`knowledge/history/engine_features.md`.

**Orders list and customer record (PR #101, web + api) are DEPLOYED 2026-12-31 (API Worker `b3d58e7e`, web
`1efb7489`):** see `knowledge/history/engine_features.md`. The web needs this API's customer orders route, so never roll
the API back on its own.

**Order page (PR #100, web only) is DEPLOYED 2026-12-31 (web `a0b66f39`):** stage-move wording, payment sheet and
overflow fixes; see `knowledge/history/engine_features.md`.

**Cancellation alerts (PR #99, web + api) are DEPLOYED 2026-12-31 (migration 60 applied, API Worker `d26c19ff`, web
`fe3694eb`):** see `knowledge/history/engine_features.md`.

**Email and e-Transfer matching fixes (PR #98, api only) are DEPLOYED 2026-12-31 (API Worker `4447275e`):** see
`knowledge/history/bug_fixes.md`.

**Order lifecycle fixes (PR #97, api only) are DEPLOYED 2026-12-30 (API Worker `5af8ea75`):** see
`knowledge/history/bug_fixes.md`.

**Grouped changes in the updated-estimate email (PRs #95 and #96, api only) are DEPLOYED (live in API Worker `5af8ea75`):** see
`knowledge/history/engine_features.md` 2026-12-25.

**Audit remediation in progress; Plan 1 (access lock-down) is deployed (2026-11-17, API Worker `fae237da`, PR #76,
migration 54 applied):** `/api/*` requires a `profiles` row, client-role table access is gone, CORS is exact-match,
Supabase sign-ups are off. See `knowledge/history/bug_fixes.md` 2026-11-17.

**Plan 2 (order save integrity) is DEPLOYED 2026-11-21 (PR #78): migration 55 applied, API Worker `44f001bb`, web
`7d23f11e`.** One-transaction order save (`save_order_with_items`) plus a `content_version` conflict check; the editor
asks before overwriting a newer save. Never roll the API back on its own while this web is live (every save would
400 on `expected_version`). Still to do: a two-tab check on the live app (save in one tab, then the other → the
conflict dialog).

**Plan 3 (payments & e-Transfer integrity) is DEPLOYED 2026-11-25 (PR #80): API Worker `ecd97da4`, web auto-deployed on merge.** See `knowledge/history/bug_fixes.md` 2026-11-25 for the behaviour and known limits. The new Gmail script is installed (2026-11-25; Script Properties `SECRET_KEY` + `SHOP_ADDRESS` set, `selfTest` and a real-deposit check passed, 5-minute trigger). **Plan 3b (duplicate guard, PR #81) is also DEPLOYED 2026-11-25: API `fe50a587`, web `35159321`.**

**Plan 4 (Toronto dates) is DEPLOYED 2026-11-30 (PR #83): API Worker `67e66728`; no web change, no migration.** Every "today" the API computes is the Toronto calendar date (`torontoDateISO()`), enforced by `lib/torontoToday.test.ts`. See `knowledge/history/bug_fixes.md` 2026-11-30.

**Plan 5 (public surface) is DEPLOYED (PR #86): web auto-deployed on merge, API Worker `0c55e9d4` deployed 2026-12-02 (the 2026-11-30 API deploy came from a stale checkout; see bug_fixes); no migration. Turnstile is ON for the website lead form** (`TURNSTILE_SECRET` set, embed carries `data-sitekey`). Leads never write to a matched customer; `/public` and `/intake` have their own rate-limit bindings and body caps; drafts are never served on `/public` (staff preview via `GET /api/orders/preview/:token`); a customer change replaces the order's public token; public routes return a generic error. See `knowledge/history/bug_fixes.md` 2026-11-30 (public routes).

**Plan 6 (customer page) is DEPLOYED: PR #88 (merged 2026-12-25; web auto-deployed on merge, API Worker `08ba650b` deployed the same day from `origin/main` `f93d9cc`); migrations 56 (`confirm_evidence`) and 57 (`review_opt_out`) applied.** See `knowledge/history/` 2026-12-25 (both files).

**Plan 7 (staff app) is DEPLOYED: PR #90 (merged 2026-12-25; web auto-deployed on merge, API Worker `ac2dbf8e` deployed the same day); migration 58 (`customer_phone_digits`) applied.** See `knowledge/history/` 2026-12-25 (both files).

**Hardening (audit remediation Plan 8) is DEPLOYED (PR #93, API `421a4f88`, 2026-12-25; migration 59 applied).** The nightly encrypted backup to Cloudflare R2 runs and its first file was opened successfully. All eight audit plans are done. The enforcing Content Security Policy goes live when `feat/enforce-csp` merges. Still worth doing: rehearse a full restore into a spare Supabase project, and require the `verify` check on `main` in GitHub. See `knowledge/history/` 2026-12-25.

**Back button and Orders home (PR #92, web only, DEPLOYED 2026-12-25):** the back chevron follows browser history, and
Orders is the home screen (Estimates moved to `/estimates`). See `knowledge/history/engine_features.md` 2026-12-25.

**Also on this branch (commit `45c82de`):** Settings → Display → **Text size** (per device; Default / Large / Extra
large). All `text-[Npx]` classes became scaled `text-Npx` tokens. Never add a new `text-[Npx]`; see systemPatterns
"Font sizes scale from one variable".

**Current branch `feat/website-lead-form` (on `origin/main` `f66424c`; commit `037e6b5` plus uncommitted follow-ups,
not deployed), web + api + MIGRATION 52 APPLIED BY HAND 2026-11-04, MIGRATION 53 WRITTEN, NOT APPLIED:** the website
"Free Estimate" form gets its backend. `POST /intake/lead`
(public, rate-limited, honeypot + fill-time, optional Turnstile) stores a `leads` row and links it to the customer
with the same email (never writing to it, since Plan 5) or creates one; adds a `lead_received` Notifications row and emails
`company_settings.email`. Staff work leads on `/leads` (sidebar dot + count): New / Handled like the Inbox, row icons for Propose visit
(emails a thank-you + a proposed estimate time, books a `proposed` estimate visit, marks the lead handled), Handled
and Delete; the Inbox list has the same Handled / Delete icons. The WordPress snippet is in
`knowledge/history/engine_features.md` 2026-11-04. Verified by tests and a throwaway harness at 1280/768/375 px;
not exercised against the live DB. **Deploy order:** apply migration 53 and deploy the API together (53 changes
the status CHECK), then the web, then paste the snippet. Live DB checked read-only 2026-11-04: migrations 50 and 51 are applied, and the API Worker was last
deployed 2026-11-04 04:39 UTC (PR #68's merge).

**Current branch `feat/dual-shades` (not merged to main, not deployed), web + api + migration 51 (APPLIED to
`lgbxxlwsdeuhdgzrjjen` 2026-11-03 — the type is live in the DB; deploy Worker then web promptly):** **Dual Shades blind type** — a
front and a back fabric on one headrail. Price = area x (front + back rate); control and bottom-rail legs doubled,
cassette/installation once (worked example $445). The back fabric is a `materials` catalogRef
(`back_material_id`), required before the order leaves draft; `back_color` is display-only
(`displayOnlyKeys`, excluded from the price lock but carried through on confirmed orders). Editor form, bulk-add
picker, Material usage back-fabric row and window count are in. api 938 / web 647 tests pass; rendered layout
checked in a throwaway harness (375/768/1280 px); NOT exercised against a real backend. Known v1 limits:
production labels, presentation filter and PDF/customer "Material:" show the front fabric only; bulk edit cannot
set the back fabric. Write-up: `knowledge/history/engine_features.md` 2026-11-03; spec
`knowledge/specs/2026-11-02-dual-shades-design.md`.

**Already on main (merged in PRs #66/#67), incomplete draft items (no migration of its own, with
`origin/main` PRs #55–#65 merged in):** **incomplete draft items.** A draft estimate saves with
blank blind type / material / height / panel width / cassette / bottom rail / control / installation / required
attribute (stored at `line_total 0`, add-ons and override kept). Completeness is judged only when the order tries
to LEAVE draft, and only while it is `draft`: the multi-estimate send (`POST /api/customers/:id/send-estimates`
refuses the whole request, naming the estimate and the item, before any token, email, status, freeze or
revision), `/mark-sent`, `/confirm`, `/status` to sent-or-later and `GET /pdf` answer 400 + message. Sent and
confirmed orders are never re-judged; a pre-lock row on a sent order and an already-quoted draft are not asked
for a hardware slot added since the send (main's immunity, kept). The editor pre-checks Send (before it saves and
opens the picker), PDF, Customer View and forward stage moves; the send picker shows another incomplete draft
disabled with an Incomplete badge (`incomplete_items` on `sendable-estimates`). The editor shows an amber
"Incomplete" chip per item and "Total excludes N incomplete item(s)" (drafts only); the Present view shows "To be
decided" and hides totals; lists show an Incomplete badge instead of a draft's partial total; `useLeaveGuard`
confirms before leaving the order page with unsaved edits (server-refreshed draft fields do not count). The
single rule is the twinned `lib/lineItemCompleteness.ts`. Verified by tests and type-checks (api 914, web 618,
lint 0 errors with one pre-existing warning in `public/embed/lead-form.js`); the pre-merge UI was checked in a
throwaway harness (chip, badge, Present). **NOT yet exercised against a real backend** (Send/picker/PDF toasts,
the leave guard); the local app talks to the live Supabase project. Write-up:
`knowledge/history/engine_features.md` 2026-11-02 and `bug_fixes.md` 2026-11-03; spec
`knowledge/specs/2026-11-02-incomplete-draft-items-design.md`.

**Deploying this branch:** it carries main's undeployed work, so main's order applies first: apply migration 50,
then deploy the Worker (api), then the web. The web must not go out before the Worker: a new web app against an
old Worker gets 400s on null panels / material. Before deploying, run a read-only count of non-draft blind rows
with an empty `trim(blinds_type)`; those orders would become unsavable from the editor until a type is chosen.

**On `origin/main` (PRs #64–#65, branch `estimate-revisions`; not deployed), api + web, MIGRATION 50
WRITTEN BUT NOT APPLIED:** estimate revisions. A send snapshots what the customer was shown
(`order_revisions.snapshot`, plus a staff-only `source` copy used to restore); the customer page
serves the latest snapshot while the estimate is `sent`/`expired` (live again from
`awaiting_payment`; orders sent before this shipped have no revision and stay live), the staff
order page shows a banner of what has NOT been sent ("3 changes not sent to the customer";
on confirmed orders "Customer confirmed Rev N — current estimate differs"), and re-sending
emails an "updated" message with the changes grouped into at most 7 lines. Revisions are cut
on a send only when something customer-visible changed; every former `stampQuotedFigures` call
now goes through `stampSent`, so the migration-48 price notices are unchanged and reset
together with revisions. Staff can restore an earlier revision as an unsent edit
(`PUT /api/orders/:id` with `restore_from_revision`, Rev N prices kept for untouched items;
409 from `awaiting_payment` on). A customer confirm records `accepted_revision_id` and is
refused (409) if the page showed an older version than the latest. The customer sees ONLY the
latest sent version and its "Updated <date> · version N" chip; nothing about earlier versions
(history, change lines, old quotes) is served on any `/public/*` route (removed 2026-10-29). Final-review fixes are in
(see the engine_features "Final review fixes" sub-entry). Not exercised
against a live database or in a browser. **Apply migration 50 first, then deploy the API, then
the web.** Details: `knowledge/history/engine_features.md` 2026-10-26; patterns in
`systemPatterns.md` "Estimate revisions".

**Legacy-data hardening, Phase 0 (on `origin/main`, code NOT deployed), MIGRATION 49
APPLIED and price-lock BACKFILL RUN 2026-10-25:** catalog rows are archived, never deleted. Settings DELETE stamps
`archived_at` + `active = false`; `line_items` FKs are `ON DELETE RESTRICT`; list endpoints still
return archived rows and the Settings pages hide them. `price_basis` is parsed (`isPriceBasis`)
everywhere it is read. `apps/api/scripts/backfill-price-locks.ts --apply` froze all 28 unlocked items on 6
orders at their stored price (0 left; every lock equals `base_unit_price ?? unit_price`). Still
to do: **deploy the API, then the web** — until the API ships, a Settings delete of a row in use
fails with a raw FK error instead of archiving. The audit
behind it, with Phases 1–4 (fingerprint code-drift guard, read-side adapter, stored breakdown +
`pricing_version`, legacy fixture corpus), is `docs/legacy-data-audit.md` (local-only). Note:
migration 48 (incl. the `quoted_notice_ack_*` columns) IS applied — verified against the live
schema 2026-10-25. See `knowledge/history/bug_fixes.md` 2026-10-25 (Phase 0).

**On `origin/main` (multi-estimate-send PRs #56–#61; not deployed), web + api, migration 48 IS
applied (see Phase 0 above):** sent estimates are now immune to
hardware options added to their blind type afterwards, and say so when a price moves. Adding
the first installation option for a type used to make **Present to customer** unreachable on
every estimate already quoted on it — the block was the web's own `buildPayload`, which had no
price-lock awareness, and `handlePresent` saves before navigating. The hardware requirement is
now enforced only on an item being QUOTED (`isAlreadyQuoted` in `lineItemDrafts.ts`, `prior` in
`resolveLineItems`); an item whose lock broke, and any line added since the send, are still
held to today's requirements. Migration 48 adds `line_items.quoted_base_price` and
`orders.quoted_total`, written by a SEND only (`stampQuotedFigures`, `'overwrite'` at a real
send — that overwrite is the reset — `'fill'` at a stage reached without one), which is what
lets the new `PriceUpdateNotice` keep showing `⚠ Price update: $200.00 → $220.00` at the top of
a line item's details form, and once under the order total, after the save that re-locked the
item. Each notice has a **Dismiss** button:
`POST /api/orders/:id/dismiss-price-notice` (optional `uid`, no figure — the Worker reads the
order's own) records the acknowledged FIGURE in `quoted_notice_ack_base` /
`quoted_notice_ack_total`, so a further move speaks up again and a send clears it.
Sending again clears both notices, including the per-item one, which needed
`applyServerFields` to refresh the server-owned draft fields after the refetch (drafts hydrate
once). Verified api 736 / web 562, `tsc` clean both sides, oxlint clean apart from the
pre-existing `public/embed/lead-form.js` warning. NOT exercised against a live database.
Deploy the API, then the web. See
`knowledge/history/bug_fixes.md` and `engine_features.md` 2026-10-25, spec
`knowledge/specs/2026-10-25-sent-estimate-price-freeze-design.md`.

**On `origin/main` (PR #56; not deployed), web + api, NO migration:** the **multi-estimate
send**. Sending is one customer-scoped action: a **Send
estimates** dialog (opened from the customer group on the Estimates page, or from the Send
button on an estimate's own page, which saves first) lists that customer's valid estimates
(`draft`/`sent`, unexpired, with items; all ticked, untick to exclude) and emails ONE link
(`/c/:token`) with an optional note and NO PDF attached. `POST /api/customers/:id/send-estimates`
(+ `GET /api/customers/:id/sendable-estimates`, logic in `apps/api/src/lib/estimateSend.ts`)
replaces the deleted `POST /api/orders/:id/send`. A send writes `sent` BEFORE freezing prices;
partial failure is a 200 `{ sent, announced, failed }`; a failed email is a 502 with no write.
Already-`sent` rows are re-announced only (no un-share). Verified api 700 / web 532, `tsc` +
oxlint clean; the dialog has not been exercised in a browser against a live database. Deploy the
API before the web. See `knowledge/history/engine_features.md` 2026-10-24.

**On `origin/main` (PR #55; not deployed), web + api, no migration:**
Delete conversation on the Inbox thread page — app only, Titan keeps the mail
(`DELETE /api/inbox/:id`; engine_features 2026-10-22). Deploy the API before the web.

**On `origin/main` (PRs #62–#63; not deployed), web-only:** every confirmation is an in-app dialog
(`ui/ConfirmProvider`, `useConfirm`; `window.confirm` is gone) and line-item deletes ask first
(`DeleteItemsDialog`). See `knowledge/history/engine_features.md` 2026-10-26.

Also on `origin/main` (not deployed; **migration 47 is applied** to
`lgbxxlwsdeuhdgzrjjen`): multiple estimates per customer. `/` is the **Estimates** page (grouped by
customer, newest first), `/orders` is confirmed-only, staff URLs are `/<customer-slug>/<order-number>`
(old `/orders/:id` links redirect), and each customer has one link `/c/:token` listing live estimates and
confirmed orders (the estimate email links it); estimates take an optional title. The Customers pages are
unchanged and the `/public` rate limit is 20/min/IP. Migration 47 is live, so the deployed (old) code is
unaffected and the new code can deploy any time. See `knowledge/history/engine_features.md` 2026-10-22.

**Merged to `main` (PR #54), web + api, migration 46 applied**: unread dots on
Inbox rows, category tabs and the sidebar, plus a "New email" Notifications entry per received
email. Same branch: the sync now runs every minute 08:00–22:00 Toronto (every 10 min overnight),
sized for the Workers Free plan's 10 ms CPU per cron run. Migration 46 is applied. See
`knowledge/history/engine_features.md` 2026-10-21 (Inbox unread dots; Inbox sync every minute).
Same branch: an **All** tab (first, default) on the Inbox — `GET /api/inbox?category=all`;
deploy the API before the web (engine_features 2026-10-21, Inbox "All" tab).

**Newest, uncommitted, web-only, no migration:** an **eye icon beside the order number** in the
order header: grey once the estimate is sent, green once the customer opened their order page
(`customer_viewed_at`). See `knowledge/history/engine_features.md` 2026-10-21.

**Newest, on branch `feat/titan-inbox` (not deployed), web + api; migration 45 APPLIED
2026-10-21, still needs two Worker secrets before deploy:** the **Titan inbox**. A 5-minute cron reads
info@blindsnisa.com (INBOX + Sent, read-only IMAP) into `email_threads` / `email_messages`;
`/inbox` shows conversations per category tab as a bubble thread (customer left, shop right);
Settings → Email Rules sorts new conversations and shows sync health. Before deploying the API:
`wrangler secret put TITAN_IMAP_USER` and `TITAN_IMAP_PASSWORD`
(dashboard or CLI; the sync skips quietly until both exist). Not yet run against the real
mailbox. See `knowledge/history/engine_features.md` 2026-10-21 (Titan inbox).

**Newest, uncommitted, web + api, needs DATABASE migration 44 applied before deploy:** a new
**Sheer** blind type that prices exactly like Curtains (`SheerBlindType extends
CurtainsBlindType`, reuses `CurtainsForm`, per-metre Materials label + Pleat Types link).
Migration 44 adds the row and copies Curtains' hardware scoping/defaults. See
`knowledge/history/engine_features.md` 2026-10-10.

**Previously (2026-09-16):**
**Newest, uncommitted, web + api, needs DATABASE migration 43 applied before deploy:** a
**Notifications page** (bell icon in the sidebar between Calendar and Settings, `/notifications`).
Lists customer edit requests, customer confirmations and incoming e-Transfers (applied or
pending), newest first, 15 per page with a bottom pager (`?page=`). Order alerts open the order;
e-Transfer alerts don't link. New table `notifications`
(`supabase/migrations/20260916000043_notifications.sql`), best-effort writer
`apps/api/src/lib/notifications.ts` called from `public.ts` (confirm, edit-request) and
`webhook.ts` (both branches), reader `GET /api/notifications`. No unread state or badge.
Verified by tests + mocked harness only. See `knowledge/history/engine_features.md`, 2026-09-16.

**Newest, on `main` (not deployed), web + small api, no migration:** the **order page is now a
section menu + one section + pricing panel**. Left rail (xl+): Send/Download/Customer View,
sections (Order Details, Items, Payments, Appointments, Manufacturer, Logs), Duplicate/Delete;
collapsible. Middle: only the selected section (`?view=`) with its own buttons. Right: pricing
(per-item prices under a collapsed "Items" disclosure) + Save; collapsible. Below xl: tab strip,
⋯ header menu, one-row bottom bar with Save. There are no Confirm / Reverse / Mark Ready buttons:
stage moves happen only on the Progress timeline, which saves first and words confirm/reverse
moves explicitly; Present to Customer is the Progress card's footer; Propose Installation and
Mark Installed are in the Installation card (Appointments). `GET /api/appointments` gained an
optional `customer_id` filter. See `knowledge/history/engine_features.md`, 2026-09-16 and 2026-09-12.

**Newest, on `main` (not deployed), api-only, no migration:** the **invoice email now shows the
balance due, not the full total**. `send-invoice` derives paid-to-date and balance from the
ledger; the card lists Order total + Paid to date, then "Balance due" (or "Paid in full"). PDF
unchanged. See `knowledge/history/bug_fixes.md`, 2026-09-16.

**On `main`, api-only: the estimate email and estimate PDF tell the customer to confirm.**
Customers saw only "View your estimate" and didn't know a confirmation was expected. The
email (`buildEstimatesEmailHtml` in `lib/email.ts`; one template for any number of estimates,
no PDF attached since 2026-10-24) carries a "How to go ahead" checklist ending in "Press Confirm
Estimate" and a "Review & confirm your estimate" button. The PDF (`customerCta(docType)`)
prints a bold instruction above a "Review & confirm online" button on estimates; invoices are
unchanged. See `knowledge/history/engine_features.md`, 2026-09-12 and 2026-10-24.

**Newest, uncommitted, web-only, no migration:** the **Material usage panel is now a read-only
fabric report**. Every per-m² give-back went away — the per-material rate boxes, the
order-wide `$/m²` and `$/m` calculator, and `giveBackAmount` / `rowGiveBack` /
`applyGiveBackPart` / `ORDER_WIDE_GIVE_BACK` with them — because their rates were session
state while the discount they wrote was saved, leaving a figure on reload that the panel could
neither explain nor undo. What remains: each material's total billed quantity, its catalog rate
beside the name as a label (`$/m²`, `$/m` for Curtains — never multiplied back out), every
contributing window listed inline with its own quantity, and a CHECKBOX per window (plus a
tri-state one per material) whose only effect is a `Selected · N windows` total at the bottom
of the dialog. `MaterialUsageRow`/`Line` carry quantity and that display rate only (no
`amount`, no `measuredQuantity`); new exports `selectedUsageTotals` and `allUsageLineKeys`;
`OrderDetail`'s four give-back state hooks collapsed into one `materialUsagePicks` set.
Touches four files, all in `apps/web/src/pages/orders/`. Verified: web `pnpm check` clean,
`oxlint` 0/0, `pnpm test` 422/422, api untouched; driven in a throwaway Vite harness (ticks,
per-unit totals, Select all matching the order total, Clear, the mixed-state row box) but
STILL not seen inside the real order page — see the blocker below. Write-up in
`knowledge/history/engine_features.md`, 2026-09-09.

**Newest, uncommitted, and needing its own DATABASE migration applied before deploy:**
**customer edit requests** (migration 41,
`supabase/migrations/20260826000041_order_edit_requests.sql`). A new `order_edit_requests`
table (`order_id` → orders ON DELETE CASCADE, `message`, `created_at`, `resolved_at`;
`authenticated_full_access` RLS, anon nothing) backs a **Request Edit** button placed to the
LEFT of Confirm on the public estimate page. It opens a dialog
(`apps/web/src/pages/customer-view/EditRequestDialog.tsx`, built on `ui/Modal`), POSTs to
`/public/estimate/:token/edit-request`, and the message surfaces as an amber card
(`apps/web/src/pages/orders/EditRequestsCard.tsx`) on the staff order page with a
**Mark resolved** button per row. Staff routes: `GET /api/orders/:id/edit-requests` and
`POST /api/orders/:id/edit-requests/:requestId/resolve`.

Design decisions worth not re-litigating: a TABLE not order columns (unlike migration 27's
`cancel_requested_at`, this is a collection); requests accepted ONLY while the order is `sent`;
message truncated to 1000 chars rather than rejected; **5 open requests per order** (benign
read-then-insert race, documented); **no email to the shop** — the order page and the activity
trail carry it; Confirm is NOT blocked by an open request and Request Edit is NOT gated on the
terms tick. Amber, not red — red stays reserved for the cancellation banner. Full write-up in
`knowledge/history/engine_features.md`, 2026-08-26; spec in
`knowledge/specs/2026-08-26-edit-requests-design.md`. Verified: `tsc` clean both workspaces,
`oxlint` clean, api 447/447, web 425/425. NOT seen in a browser and NOT deployed; the routes
500 until migration 41 is applied to project `lgbxxlwsdeuhdgzrjjen`.
## Where things stand (as of 2026-09-03)

**Current branch: `claude/order-deletion-cascade-hiotl7`** (not merged, not deployed). Order
deletion now has one owner, `apps/api/src/lib/orderDelete.ts`, called by `DELETE
/api/orders/:id`. A deleted order takes line items, activity log, payments, change requests,
the installation appointment and every stage stamp with it (all by FK cascade) and leaves the
customer, their estimate visits, and the `etransfers` inbox standing. The fix it exists for:
`etransfers.order_id` is `ON DELETE SET NULL`, so a deleted order used to leave its transfers
`status = 'applied'` pointing at nothing — invisible to `/api/payments/pending` and to every
order page. They are now released back to the pending inbox BEFORE the order row goes (and
re-applied if the delete fails). **Migration 42
(`20260903000042_release_stranded_etransfers.sql`) is NOT yet applied** to project
`lgbxxlwsdeuhdgzrjjen`; it is data-only and frees the one row earlier deletions already
stranded. Web side: both delete confirmations name what goes, and `useDeleteOrder` now also
invalidates `['appointments']` and `['payments','pending']`. Write-ups in
`knowledge/history/engine_features.md` and `bug_fixes.md`, both 2026-09-03.

**Merged to `main` (PR #45): `feat/customer-edit-mode`** (not deployed). `/customers/:id` now
opens READ-ONLY and a pen button enters edit mode; the order editor's customer card got the
same pen, opening `components/CustomerEditModal` so a wrong number or street can be corrected
without leaving the order. The editable form was extracted to `lib/customerForm.ts` (pure
state, `toCustomerInput`, `validateCustomerForm`, `isCustomerFormDirty` — the only new tests,
21 of them) and `components/CustomerFields.tsx`, shared by both surfaces;
`components/CustomerCreateModal.tsx` was deliberately left on its own compact layout. NO api,
schema, hook or route changes. Spec `knowledge/specs/2026-09-02-customer-edit-mode-design.md`,
plan `knowledge/plans/2026-09-02-customer-edit-mode.md`, write-up in
`knowledge/history/engine_features.md` 2026-09-02.

Two constraints from that work worth not rediscovering. **`CustomerEditModal` must stay mounted
at `OrderDetail`'s page tail, OUTSIDE the `fieldset disabled={readOnly}` wrapper** — inside it,
the dialog inherits the disabled fieldset and nobody can type. And **the base layer gives every
anchor a 44px min-height**, so a linked value in a label/value row needs `inline-flex
items-center` or it sits at the top of a 44px box with all the slack below it.

That work also surfaced a long-standing bug, now fixed: `AddressAutocomplete` opened a
suggestion dropdown over any freshly LOADED address, because `selectionLocked` started `false`
and the debounce effect runs on mount. It now starts locked when the field mounts with a value.
See `knowledge/history/bug_fixes.md` 2026-09-02.

**Still outstanding from the 2026-08-26 edit-requests work (now committed on `main` at
`925d7b1`): migration 41 has NOT been applied** to project `lgbxxlwsdeuhdgzrjjen`
(`supabase/migrations/20260826000041_order_edit_requests.sql`). The customer edit-request
routes 500 until it is. Details in `knowledge/history/engine_features.md`, 2026-08-26.

**The send dialog carries a copy-the-link area.** `apps/web/src/components/CopyLinkField.tsx`
(read-only URL input + Copy button, with `navigator.clipboard` → `document.execCommand` →
"press Ctrl/Cmd+C" degradation) sits under the note box in `SendEstimatesDialog` and shows the
CUSTOMER link (`/c/:token`), so a consultant can hand the page over WhatsApp/SMS without being
forced through the app's own email. The dialog mints the customer token through the existing
public-link mutation; a mint failure degrades only the copy field, never the email path. (It
replaced the per-order send sheet on `OrderDetail`, which showed `/customer/<public_token>`.)
See `knowledge/history/engine_features.md`, 2026-09-01 and 2026-10-24.

**Also on `main` now — ONE order view** (merged via PR #44; the paragraph below was
written while `feat/unified-order-view` was still a separate branch):

**Newest, on branch `feat/unified-order-view` (three commits, not merged): ONE order view.**
`/orders/:id/overview` and `OrderOverview.tsx` are deleted. `/orders/:id/present` is the app's
only read-only order view and absorbed everything Overview carried — Note column, Unit price
with the `show_original_price` strikethrough, an Add-ons column, an Other-items TABLE, and
Paid / Balance due. A **Price breakdown** switch on the title row governs per-choice money only
(option `+$` amounts, their footer totals, add-on prices, the Add-ons column); line totals,
the footer overall and the order strip are on screen in BOTH states. Off on load, not persisted.
Every stage's action set now offers the one **Present to Customer** action (same tab, saves
first); `ICONS.overview` and the `overview` StageAction are gone.

Decisions worth not re-litigating: all blinds stay in ONE filterable table (Overview's
per-blind-type tables were deliberately dropped — the `Blind type` column already says it);
Size stays `(120 + 80) × 210`; the Add-ons column hides WITH the breakdown and appears only
when a visible line has one. There is NO Adjustment column any more: `describeLineBreakdown`
fits the material cell against `unit_price` (charged) rather than `base_unit_price`, so a price
override is absorbed into the material cell and what is left over is the add-ons total by
construction. `show_original_price` is therefore the ONE control over whether an override is
disclosed anywhere — through the struck-through unit price alone, independent of the toggle in
both directions, matching what `public.ts` and the PDF assembly already did. Overview's amber
"price overridden" dot is dropped for the same reason. New modules: `presentationCells.tsx`,
`presentationMoney.ts`, `BreakdownToggle.tsx`, `PresentationOtherItems.tsx`.
`presentationFilters.ts` untouched.

Gotcha worth remembering: `money` had to move OUT of `presentationCells.tsx` into its own
plain-TS module — `oxlint`'s `react(only-export-components)` fails a `.tsx` that exports both
components and a function, because it costs the file its Fast Refresh boundary.

Verified `tsc`/`oxlint` clean, web 433/433 (+8, `presentationMoney.test.ts`), and the rendering
checked in a throwaway Vite harness in both toggle states — line totals byte-identical, every
row reconciling, cell counts matching. NOT verified against live data: the totals strip's
Paid/Balance rows and the stage-action wiring (no `apps/web/.env` in this worktree).
Full write-up in `knowledge/history/engine_features.md`, 2026-08-28; spec in
`knowledge/specs/2026-08-28-unified-order-view-design.md`.

## Previously (as of 2026-08-26)

NOTE: everything below this point was written on 2026-08-25 and several of the items it calls
"uncommitted" have since landed on `main` (order-list pagination, the row Delete button,
price-lock on confirmed orders). Trust `git log` over the wording below.

On `main` at `2781d31` ("material-usage-updated" — the Material usage PER-WINDOW breakdown is
now committed and plain history, `knowledge/history/engine_features.md` 2026-08-25; bulk edit
v3, the Material usage DIALOG and the composing give-backs landed before it, same file
2026-08-25/2026-08-22).

Uncommitted in the worktree, on `main` with no branch or PR yet: **the calendar's under-grid
sections are upcoming-only**, web-only, one file
(`apps/web/src/pages/calendar/ScheduleSections.tsx`), no API/hook/query surface. A local
`hasPassed(date, time)` drops an appointment from the "Estimate appointments" /
"Installation appointments" lists once its 1-hour visit window has ended, so those sections
read as a worklist instead of a growing log. Past appointments are untouched everywhere else:
their chips stay on the month grid above and "See All" (`/appointments`) remains the archive.
Expect a fully past month to show empty sections with chips still on the grid — intended.
Detail in `knowledge/history/engine_features.md`, 2026-08-25. Verified: web `pnpm check`
clean, `pnpm lint` 0/0, `pnpm test` 399/399; api untouched; NOT seen in a browser, and
`ScheduleSections` still has no covering tests. Not deployed.

Also uncommitted, independent of the calendar change and touching one file
(`apps/web/src/pages/orders/MaterialUsageDialog.tsx`): the per-window breakdown committed in
`2781d31` is now COLLAPSED by default, behind a `Per window` disclosure button in a new
non-exported `LineBreakdown` component. Its `open` flag is local `useState` — the one
deliberate exception to the "lift every piece of state" rule in `MaterialUsageDialogProps`,
because the panel renders once inside the dialog and is meant to be forgotten on dismissal.
Aggregation is unchanged, so the 399 tests still cover it; the disclosure itself is
render-only and untested, like the rest of the dialog's UI. NOTE: `apps/web/.env` and
`.env.local` DO exist in this worktree now, so the long-standing "the app can't boot at all"
blocker below is out of date for anyone with a Supabase login.

Also uncommitted, web-only, same one file (`apps/web/src/pages/orders/OrderList.tsx`): **every
orders-list row now carries Delete beside Duplicate**, in a shared `RowActions` strip
(identical at both breakpoints, only the geometry differs; row padding widened `pr-14` →
`pr-24` to clear it). Delete confirms by order number and reuses the existing `useDeleteOrder`
hook and `DELETE /api/orders/:id` — no API, hook or schema change, and no looser rule than the
order page's own Delete. Own pending state per row; nothing navigates on success, the row just
leaves the invalidated list. Detail in `knowledge/history/engine_features.md`, 2026-08-25.

Also uncommitted, web-only, one file (`apps/web/src/pages/orders/OrderList.tsx`): **the orders
list is paginated at 15 per tab**, pager bottom-right under the list (range label, Previous,
"Page N of M", Next), hidden when the tab fits on one page. Paging is client-side over the
tab result already fetched, so no API/hook/query-key change and no request per page; the
summary tiles still count the whole tab, not the page. `page` is state but the rendered page
is derived and clamped to `totalPages`, so a shrinking result can't strand the user on an
empty page; tab switch and search both reset to page 1. KNOWN CEILING: `GET /api/orders`
caps at `.limit(100)`, so the pager cannot reach past the first 100 orders of a tab —
going further is a server-paging change, not a UI one. Detail in
`knowledge/history/engine_features.md`, 2026-08-25. Verified: `tsc` clean; NOT seen in a
browser (the dev server stops at the login wall) and `OrderList` has no covering tests.

**Also uncommitted, and needing its own DATABASE migration applied before deploy:**
customer-facing **maintenance mode** (migration 40,
`supabase/migrations/20260825000040_company_maintenance_mode.sql`). `company_settings` gains
`maintenance_mode boolean not null default false` + `maintenance_message text not null
default ''`. A single `app.use('*')` gate in `apps/api/src/routes/public.ts` — after the rate
limiter, before every handler — answers all eight `/public/*` routes with
`503 { error, maintenance: true, message }` while the flag is on, touching no order or
appointment row; `/api/*` stays open on purpose. Staff flip it on Company Info
(`CompanyInfo.tsx`), where the switch saves IMMEDIATELY rather than waiting for Save, and
`MaintenanceBanner` in `Layout` keeps an amber strip on every authenticated page so the state
is impossible to forget. Customers get a "Back shortly" card via
`apps/web/src/lib/maintenance.ts`, which requires the 503 AND the explicit flag so a real
outage still reads as an error. Verified: api 428/428, web 425/425, `tsc` + `oxlint` clean
both sides; NOT seen in a browser (needs the migration applied). Detail in
`knowledge/history/engine_features.md`, 2026-08-25.

**Also uncommitted, and the one other change here that needs a DATABASE migration applied
before deploy:** the per-item price lock, in force from SEND onward (migration 39,
`supabase/migrations/20260825000039_line_items_price_lock.sql`). `line_items` gains
`locked_base_price` + `locked_inputs_fingerprint`; the multi-estimate send (`POST /api/customers/:id/send-estimates`) and
`/mark-sent` freeze every item at its calculated price, `PUT /:id` re-uses the frozen figure while a fingerprint of
that item's pricing inputs still matches, and `/confirm` plus any manual stage move to `sent`
or beyond freeze whatever is not frozen yet. `draft` is the only live-priced status: only
returning an order to draft (manual status change, or reviving a lapsed estimate) releases a
lock — unconfirming does not, since the order lands back on `sent`. New
modules: `apps/api/src/lib/priceLock.ts` (pure fingerprint rule) + its live-preview twin
`apps/web/src/lib/priceLock.ts`, and `apps/api/src/lib/priceLockStore.ts` (freeze/release/read).
Editor drafts carry `lock`, the preview prices from it, and `LineItemRow` shows a padlock while
it holds. Detail in `knowledge/history/engine_features.md`, 2026-08-25. Verified: api 429/429,
web 425/425, both `tsc` clean, `oxlint` clean; NOT seen in a browser. **Apply the migration
before deploying the Worker** — every save writes both columns, so the new Worker against the
old schema would fail every order write.

Note for the next session: `pnpm install` had to be re-run here — `apps/web/node_modules/
typescript` was an empty directory and `pnpm check` died with `Cannot find module …/typescript/
bin/tsc` until it was.

`main` itself is clean and carries, most recently: the fully manual order-lifecycle override
(`POST /api/orders/:id/status`, every Progress-timeline stage a one-click move — merged via
PR #38, `knowledge/history/engine_features.md` 2026-08-20) and per-option prices on the
customer's documents (the four hardware options print what they added to the line beside
their names on the estimate/invoice PDF and the public customer page, via
`apps/api/src/lib/optionBreakdown.ts`'s `optionLineAmounts` and the public payload's
`option_prices`). Both were previously tracked here as in-flight/uncommitted; both are now
plain commits on `main` (`1cf4fea`, `be8972d`).

Live on `main`: server-authoritative pricing with per-type blind modules (Curtains is the one
type with a divergent formula); per-type hardware scoping + price basis; per-blind-type saved
defaults (Settings → Defaults); bulk-add (multi-section, works before a type/material is
chosen) as the only bulk-entry path; bulk edit v2 (type + colour); drag-and-drop line-item
reorder + a 3-dot row menu (Show/Hide, Duplicate, Move up/down); line-item price overrides +
custom add-ons; order duplication; warranty certificates on paid-in-full; payment receipts;
installation scheduling + cancellation requests; the public order-summary/tracker page; PWA
install + pull-to-refresh; the soft-dashboard UI redesign with a shared `components/ui/`
primitive layer.

## Next steps / open work
- **Estimate revisions need migration 50 applied** (`20261026000050_order_revisions.sql`) to
  `lgbxxlwsdeuhdgzrjjen` before the API ships — until then every send/stage stamp and the customer
  page's revision read would fail. Then deploy the API, then the web, and click through a real
  send -> edit -> banner -> re-send ("updated" email) -> customer view -> restore flow.
- **The Material usage dialog has never been seen inside the real order page.** This
  worktree has no `apps/web/.env` (only `.env.example`), so
  `apps/web/src/lib/supabaseClient.ts` throws `Missing VITE_SUPABASE_URL or
  VITE_SUPABASE_ANON_KEY` at module init and the app never gets past a blank page. A
  throwaway component harness has verified the dialog's own layout and behaviour at each
  rewrite — most recently the 2026-09-09 read-only version's ticks, per-unit selected totals,
  Select all / Clear, and the tri-state row checkbox — but nobody has seen the trigger row in
  the real totals rail or the mobile totals card. Its aggregation is under test, its rendering
  inside the page is not. Needs
  `apps/web/.env` (`VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` for project
  `lgbxxlwsdeuhdgzrjjen`), a valid login, and `apps/api/.dev.vars` with the service-role
  key before this can be driven end to end.
- Nothing in this app has been driven on a real phone by a human — every staff route sits
  behind `ProtectedRoute`, so the standing ask across almost every branch has been "verify on
  an actual device." The one exception: on a 2026-08-20 maintainer report that the bulk-add
  measurement row's Width field was unreadable on a phone, the row (`RowFields` in
  `BulkAddSectionCard.tsx`) was rendered through a throwaway Vite entry (component-level, not
  the live app) and confirmed at 375×812 — it is now TWO lines (room name + ✕ above,
  `grid-cols-[3fr_2fr]` Width/Height below) because the 44px "+" panel-separator button eats
  ~48px from whichever field carries it, and the old even one-line split
  (`grid-cols-[4fr_3fr_3fr]`) left under four digits of the width value visible. Everything
  else in bulk-add's newest UI (card/row contrast, wider popups) is still unverified in any
  browser.
- No `KeyboardSensor` on the line-item drag reorder — pointer/touch only; the row menu's Move
  up/down is the only keyboard/screen-reader path.
- No API route test for `GET`/`PUT /api/settings/blind-type-defaults`.
- Defaults page: a sibling field's already-in-flight PUT can still land a stale value if
  another field's save is rejected mid-request (partially mitigated by `pendingWrites` +
  `nextDraftForSave`; fully closing it needs serialized saves or a request-generation token).
- Terms acceptance on the customer page is a UI gate only — not persisted (no
  `terms_accepted_at`, no snapshot of which terms text was shown).
- `OrderDetail.tsx` (~3,170 lines) and `apps/api/src/routes/orders.ts` (~2,220 lines) are well
  past the 800-line guideline (AI_GUIDELINES §6) — reduce opportunistically when already
  working in them, per §8.
- Address autocomplete (`lib/addressSearch.ts` + `AddressAutocomplete.tsx`) is ON again
  (`ADDRESS_SEARCH_ENABLED = true`, 2026-08-20) with a selection lock that keeps the dropdown
  dormant after a pick until the field is typed in or deleted from. The Photon accuracy
  complaint that closed it on 2026-08-01 was accepted, not fixed — expect wrong or missing
  streets for some service-area addresses. Live in-app behaviour is unverified.

## Active decisions / learnings not obvious from the code
- Hono literal routes (e.g. `/calendar`, `/settings/blind-type-defaults`) must be registered
  before `/:id` param routes in the same group, or the param route swallows them.
- `applyTypeDefaults` (`lineItemDrafts.ts`) is the one place a blind-type change resets an
  item's options — three call sites route through it (single-item dropdown, bulk edit,
  bulk-add section).
- `bulkRowHasContent` / `bulkAddHasContent` are the one "has this bulk-add sheet got typed
  content" test — used for the confirm count, the enabled state, and the discard-confirmation
  guard. Don't re-derive it inline.
- Twin files (`lib/pricing.ts`, `lib/totals.ts`, `lib/blindTypes/*`, `lib/customerName.ts`,
  `lib/lineItemAdjustments.ts`) must be edited on both `apps/api` and `apps/web` — see
  AI_GUIDELINES §1.
- `calculateUnitPrice` is now the SUM of `describeUnitCosts()` rather than a parallel
  calculation. Two details are load-bearing and look like style if you don't know why: the
  material leg is destructured OUT of the reduction, and `describeUnitCosts` inserts hardware
  legs in the fixed order `cassette, bottom_rail, control, installation`. Float addition is not
  associative, so this reproduces the historical `material + ((h1 + h2) + h3)` association
  exactly — the refactor is bit-identical, not merely equivalent. Don't "tidy" either one.
- Option cells on the Presentation page are FITTED to `round2(calcUnit × qty)` with the
  material cell absorbing the correction, never summed independently. `line_total` is
  `round2(unit_price × qty) + addonsTotal`, so independently-rounded legs miss it by up to two
  or three cents and would show phantom money on an ordinary line. The fit is against
  `unit_price`, so the leftover figure IS the add-ons total by construction and the invariant
  is `Σ cells + add-ons === line_total`. Consequence to know before touching it: a line
  discounted below its own hardware fits the material cell NEGATIVE, and it is left that way
  deliberately — the row has to add up and there is no adjustment column to park a remainder
  in. `OptionValue` renders the sign rather than prefixing `+`.
- `docs/` is gitignored in this repo. Specs and plans go in `knowledge/specs/` and
  `knowledge/plans/`, NOT the `docs/superpowers/...` default the planning skills suggest.
- `blindDraftInputs(draft, catalogs)` (`lineItemDrafts.ts`) is the priced-inputs assembly
  extracted out of `blindDraftPrice` so a second consumer (the Material usage panel's
  aggregator) shares the exact same completeness gating instead of a looser copy.
  `blindDraftPrice` is now a thin caller of it — reach for `blindDraftInputs` for anything
  that needs a blind draft's `BlindPricingInputs` without wanting the dollar figure.
- `describeMaterialUsage` (blind-type modules) is pinned to `materialCost` by a test, not
  by construction — see `systemPatterns.md`. Don't refactor one to derive from the other.
- Money-triggered side effects (email + a persisted flag) belong in a `lib/` helper called
  from every door that can produce the event (a consultant's own action AND the e-Transfer
  webhook), never inline in one route — see `lib/warrantyIssue.ts`, `lib/payments.ts`.
- The automatic production trigger (awaiting_payment → in_progress) fires only when the ledger
  reaches the 50% deposit (`round2(total/2)`, half-cent epsilon), computed inside
  `recordOrderPayment` by re-reading the ledger AFTER the insert — so both doors and a run of
  smaller payments behave identically. Manual advancement is a SEPARATE route and is
  intentionally not gated ("manual progress below 50% is allowed"). Payment-deletion auto-
  revert stays "only when the ledger is emptied" for the same reason — a manual/threshold
  advance must not be auto-undone.
- The customer page must never derive money (AI_GUIDELINES rule 1): "deposit reached?" on
  `CustomerView` compares `amount_paid` to the server's `deposit_due`, it does not compute
  `total/2` itself. Likewise the "How to pay" figure is always a server field the page merely
  selects and labels — `deposit_due` up front, `balance` (total − paid) once installed —
  through `PaymentSection`'s `amountDue` descriptor; the box never does arithmetic.
- Expiry is symmetric across ONE threshold (`today`, `YYYY-MM-DD` string compare):
  `applyDefensiveExpiry` expires a `sent` order when `expiry_date < today`; `PUT /api/orders/:id`
  revives an `expired` order to `draft` when the edited `expiry_date >= today`. Revive targets
  `draft`, not `sent` (nothing re-sent yet), and only an `expired` order is rewritten. Keep the
  two comparisons in lockstep — a drift between them would leave orders that are neither
  expired nor revivable.
- The orders list is sorted server-side in `GET /api/orders`: `order_date` DESC, then
  `created_at` DESC. Keep the sort on the server — the route caps at 100 rows, so a client-side
  sort would only reorder the slice the cap kept.
