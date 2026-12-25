# Progress

> This file reflects CURRENT state only — no dated history. Overwrite it each time state
> changes; don't append entry after entry. Full change/bug history lives in
> `knowledge/history/engine_features.md` and `knowledge/history/bug_fixes.md`.

## What Works

**Access lock-down (audit remediation Plan 1), deployed 2026-11-17:** `public.profiles` is the staff allow-list;
`/api/*` needs a verified session AND a `profiles` row (403 / 503 fail-closed); RLS has no client-role policy and
`anon`/`authenticated` hold no table privileges; exact-match CORS; sign-ups disabled. See `knowledge/history/bug_fixes.md` 2026-11-17.

**Order save integrity (audit remediation Plan 2), DEPLOYED 2026-11-21 (PR #78; migration 55, API `44f001bb`, web
`7d23f11e`):** an order save is one Postgres transaction (`save_order_with_items`) and a save from an
out-of-date screen is refused with 409 `version_conflict`; the editor offers Overwrite or Cancel. Do not roll the API
back alone while this web is live (every save would 400 on `expected_version`).

**Payments & e-Transfer integrity (audit remediation Plan 3), DEPLOYED 2026-11-25 (PR #80; API `ecd97da4`, web auto-deployed):** unconfirm is refused while a payment exists; one payment per submit (`client_key`) and per e-Transfer (guarded claim, `lib/etransferClaim.ts`); the webhook stores the e-Transfer row first and requires the Gmail message id; deleting a payment returns its e-Transfer to pending (`lib/paymentDelete.ts`). The new Gmail script is installed (2026-11-25; Script Properties `SECRET_KEY` + `SHOP_ADDRESS` set, `selfTest` and a real-deposit check passed, 5-minute trigger). **Plan 3b (e-Transfer / hand-entered duplicate guard) DEPLOYED 2026-11-25 (PR #81; API `fe50a587`, web `35159321`):** a same-amount payment dated within 3 days that came in the other way is held (webhook) or asked about (hand entry, applying a pending transfer). See `knowledge/history/bug_fixes.md` 2026-11-25 (both entries).

**Toronto dates (audit remediation Plan 4), DEPLOYED 2026-11-30 (PR #83; API `67e66728`, no web change, no migration):** default order and payment dates, estimate expiry (per-read check and daily cron), the customer-link visibility check, sendable estimates and warranty dates all use the Toronto calendar date. A source-scanning test fails the build if the UTC "today" pattern returns. See `knowledge/history/bug_fixes.md` 2026-11-30.

**Public surface (audit remediation Plan 5), DEPLOYED (PR #86; web auto-deployed 2026-11-30, API `0c55e9d4` 2026-12-02, no migration):** website leads link to an email-matched customer without writing to it; `PUBLIC_LIMITER` / `INTAKE_LIMITER` rate-limit bindings with separate budgets, plus 413 body caps; `/public/estimate/:token` 404s a draft and the staff preview uses `GET /api/orders/preview/:token`; changing an order's customer replaces its public token; public routes log errors and return a generic message. Turnstile is on for the lead form. See `knowledge/history/bug_fixes.md` 2026-11-30.

**Customer page (audit remediation Plan 6), DEPLOYED (PR #88, API `08ba650b`, 2026-12-25; migrations 56 and 57 applied):** retry card for failed loads, confirm errors in the action bar, a confirm dialog with recorded acceptance, error boundary + 404 route, cancellation emails for removed visits, review-email opt-out. See `knowledge/history/` 2026-12-25.

**Staff app (audit remediation Plan 7), DEPLOYED (PR #90, API `ac2dbf8e`, 2026-12-25; migration 58 applied):** word and phone-digit search, unsaved order edits recovered from the device, staff names in the activity log, API timeouts and clean sign-out, visit date and overlap checks, list-limit notice. See `knowledge/history/` 2026-12-25.

**Hardening (audit remediation Plan 8) is DEPLOYED (PR #93, API `421a4f88`, 2026-12-25; migration 59 applied).** The nightly encrypted backup to Cloudflare R2 runs and its first file was opened successfully. All eight audit plans are done. The enforcing Content Security Policy goes live when `feat/enforce-csp` merges. Still worth doing: rehearse a full restore into a spare Supabase project, and require the `verify` check on `main` in GitHub. See `knowledge/history/` 2026-12-25.

**Text size setting (Settings → Display, per device; commit `45c82de` on `feat/website-lead-form`, not
deployed):** Default / Large / Extra large scale every font via `--font-scale`; see engine_features 2026-11-04.

**Dual Shades, on `feat/dual-shades` (not merged, not deployed; migration 51 APPLIED to
`lgbxxlwsdeuhdgzrjjen` on 2026-11-03 — the type is live in the DB, so deploy promptly):** a new blind type with a front and back fabric — priced as
area x (front + back rate) with control and bottom-rail legs doubled, back fabric a required `materials`
catalogRef, display-only `back_color`, editor form + bulk-add picker, Material usage back-fabric row and window
count. Tests pass (api 938, web 647); layout checked in a harness. v1 limits: labels/presentation filter/PDF
"Material:" are front-fabric only; bulk edit cannot set the back fabric. See `knowledge/history/engine_features.md`
2026-11-03.

**Incomplete draft items, on `feat/incomplete-draft-items` (no migration of its own; `origin/main` merged in):** a
draft saves with open blind choices or measurements (stored at $0); the order is only refused when it tries to
leave draft (the multi-estimate send — the whole request, naming the estimate and item — Mark sent, Confirm, a
stage move to Sent+, the PDF), by the editor first and the Worker regardless, before any email, freeze, revision or
status write. The send picker shows another incomplete draft disabled with an Incomplete badge. Sent and confirmed
orders keep today's behaviour exactly, including main's immunity to hardware options added after a send. Editor
chip and total note, Present "To be decided", list badge and the unsaved-changes leave guard are in. Tests and
type-checks pass (api 914, web 618); see the known issue below about browser checks.

**Estimate revisions, on `origin/main` (PRs #64–#65; migration 50 written, NOT applied, not
deployed):** a send records a revision (customer-view snapshot + staff restore copy) only when
something customer-visible changed. The customer page shows only the latest sent version with
its "Updated <date> · version N" chip (no earlier versions, no "what changed"; the public
payload carries nothing about earlier versions); the staff order page has a revision banner (in sync / "N changes not sent
to the customer" / sent before tracking / "Customer confirmed Rev N — current estimate
differs"), history, Send update and Restore; the re-send email says "updated" and lists up to 5
changes; the public confirm stores `accepted_revision_id` and 409s a stale page.
Migration-48 price notices are unchanged and reset together with revisions via `stampSent`.
Not exercised against a live database or in a browser.

**Quoted-price immunity and price-update notices, on `origin/main` (migration 48 applied, not
deployed):** a hardware option added to a blind type no longer
reaches back into estimates already quoted on it, so Present to customer works on them again;
only an item being quoted — new, or one whose own pricing inputs were just edited — must
satisfy today's requirements. A line item whose price has moved since the last send shows
`⚠ Price update: $200.00 → $220.00` at the top of its details form, and the order shows the
same under its total; sending again re-stamps `quoted_base_price`/`quoted_total` and both go
quiet. Either notice can be dismissed, which records the acknowledged figure on the order (not
per device) — so a later move speaks up again, and the next send clears it (the per-item notice
too: `applyServerFields` refreshes the server-owned draft fields after the send's refetch,
since drafts hydrate once). api 736 tests, web 562, `tsc` clean; not exercised against a live
database.

**Multi-estimate send, on `origin/main` (PR #56; no migration, not deployed):** one
customer-scoped **Send estimates** dialog (from the customer group on the Estimates page, or
the Send button on an estimate's page, which saves first and is hidden for `expired`) emails
ONE customer link covering the ticked estimates, no PDF attached.
`POST /api/customers/:id/send-estimates` and `GET /api/customers/:id/sendable-estimates`
replace the deleted `POST /api/orders/:id/send`. A send marks drafts `sent` before freezing
prices; a partial write failure is a 200 `{ sent, announced, failed }`; a failed email writes
nothing. api 700 tests, web 532, `tsc` and oxlint clean; the dialog has not been exercised in a
browser against a live database.

**Multiple estimates per customer, merged to local `main` (migration 47 applied):** estimates grouped by customer
on the home page (newest estimate first), a confirmed-only Orders page, optional estimate
titles, `/<customer-slug>/<order-number>` staff URLs, and one customer link (`/c/:token`) that
lists every live estimate so the customer picks and confirms one. Tests and type-checks pass;
see the known issue below about migration 47.

**Inbox (Titan email), on `feat/titan-inbox`:** every 5 minutes the API Worker reads new
mail from info@blindsnisa.com's INBOX and Sent folders (read-only IMAP), groups it into
conversations (reply headers, else subject + other party), trims quoted history, sorts new
conversations with Settings → Email Rules, and auto-links a customer when exactly one has the
sender's email. `/inbox` has Inquiry / Supplier / Payment / Other tabs with New/Handled, and
each conversation is a bubble thread with category, customer/order link and Mark handled.
Unread dots (rows, tabs, sidebar) and a "New email" Notifications entry per received email are
on `feat/inbox-unread` (migration 46).

**Order lifecycle:** draft → sent → awaiting_payment → in_progress → ready → installed
(+ expired), auto-expiry on sent (only `sent` orders lapse). Editing an `expired` estimate's
expiry date to today-or-later revives it to `draft` (never straight to `sent` — a fresh send
is the only path back) inside `PUT /api/orders/:id`, mirroring the `< today` rule that expired
it; a still-past date leaves it expired, and no non-expired status is ever rewritten there.
Confirmation is reversible by staff only, and only pre-payment. On the staff order page, stage moves (confirming, reversing a confirmation, marking ready) happen ONLY on the Progress timeline, which saves first; the stage-action slot always leads with Save, and Mark Installed lives in the Installation card. SENDING the estimate (the multi-estimate send or `/mark-sent`) FREEZES every line item's calculated price (`line_items.locked_base_price` + an inputs fingerprint, migration 39): a later formula or catalog change cannot move a price the customer was quoted, and only an item whose own pricing inputs are edited is re-priced and re-locked. Confirming, and any manual stage move to `sent` or beyond, freezes whatever is not frozen yet. `draft` is the only live-priced status — returning an order to draft (manual status change, or reviving a lapsed estimate) is the only thing that releases the locks; unconfirming does not, since the order lands back on `sent`. Payments ledger with a derived balance (never stored); the PDF is an Estimate until
the first payment, then an Invoice. Production starts automatically only when the ledger
reaches the 50% deposit (`recordOrderPayment` gates awaiting_payment → in_progress on
`round2(total/2)`; shared by the staff route and the e-Transfer webhook) — a sub-deposit
payment is recorded but does not advance, and staff may still advance an under-deposited
order by hand. Deleting the LAST payment reverts in_progress → awaiting_payment; dropping
below 50% while some payment remains does not (manual/threshold advances are not auto-undone).
Order duplication re-prices from the current catalog and leaves payments/logs/appointment/
warranty/public-token behind. DELETING an order takes everything that belongs to it — line
items, activity log, payments, change requests, the installation appointment and every stage
stamp — and leaves the customer, their estimate visits, and the `etransfers` inbox standing;
transfers applied to the order are released back to the pending inbox rather than left marked
`applied` on nothing (`apps/api/src/lib/orderDelete.ts`; the button itself is offered at every
stage). The STAGE is no longer guarded either: `POST /api/orders/:id/status` sets any of the six stages from any status,
timeline-driven, with `sent_at`/`confirmed_at`/`installed_at` reconciled off the target stage
index and the installation appointment dropped below `ready`. It never emails and never
touches the payment ledger; the guarded routes (`/confirm`, `/ready`, `/installed`, `/revert`,
`/mark-sent`, `/in-progress`) remain for the email, payment, and customer-confirm flows.

**Customer records (view/edit, branch `feat/customer-edit-mode`):** `/customers/:id` opens
READ-ONLY — label/value rows, `mailto:`/`tel:` on the two contact fields, billing collapsed to
one line when it mirrors shipping — and a pen button in the header enters the editable form.
Cancel prompts only when the form actually differs from the record; saving returns to the view
rather than the list; Delete lives inside edit mode. The same pen sits on the order editor's
customer card and opens `CustomerEditModal`, which writes the `customers` row WITHOUT saving or
dirtying the order. `/customers/new` is unchanged. The form is defined once in
`lib/customerForm.ts` + `components/CustomerFields.tsx` and shared by both surfaces;
`CustomerCreateModal` deliberately keeps its own compact layout.

**Customer edit requests (migration 41, not yet applied):** a **Request Edit** button sits to
the LEFT of Confirm on the public estimate page. It opens a dialog, POSTs free text to
`POST /public/estimate/:token/edit-request`, and files a row in the new `order_edit_requests`
table; staff see the open ones as an amber card on the order page and close each with
`POST /api/orders/:id/edit-requests/:requestId/resolve`. Accepted only while the order is
`sent`, capped at 5 OPEN per order, message truncated to 1000 chars. It changes NO status, no
line item and no money, does not block Confirm, and sends the shop no email — the order page
and the activity trail are the notification. `resolved_at` is the whole lifecycle and is never
cleared, so the rows are also the history.

**Maintenance mode (migration 40, not yet applied):** `company_settings.maintenance_mode` +
`maintenance_message` close the CUSTOMER surfaces only — one gate in `routes/public.ts` answers
every `/public/*` route 503 with the configured wording (or a fallback), reading and writing no
order or appointment row, while `/api/*` stays fully open. Staff toggle it on Company Info
(saves immediately, not on the Save button) and an amber `MaintenanceBanner` sits on every
authenticated page while it is on. The customer pages render a "Back shortly" card only for a
503 that also carries the explicit `maintenance` flag, so a genuine outage still reads as an
error.

**Customer-facing:** a permanent public order-summary page (not one-shot) with a 5-step
tracker (Confirmed → Awaiting Payment → In Production → Ready → Installed), the quoted 50%
deposit, e-Transfer instructions, cancellation request/withdraw, installation confirm/
request, and collapsible line items/terms. The "HOW TO PAY" block is windowed to when the
customer actually owes a transfer (`showHowToPay`): shown while the deposit is outstanding,
hidden once the 50% is in and the order is in production/ready, and shown again at
installation if a balance remains. Its single figure follows the same split — the server's
`deposit_due` ("Deposit due now (50% of total)") up front, the server's `balance`
(total − paid, "Pay your balance") once installed and owing — via `PaymentSection`'s general
`amountDue` descriptor; the balance is the one figure deliberately shown twice (totals block +
payment box, beside the address). Confirming scrolls the page back to the top (Confirm sits
in the fixed bottom bar). Confirm is gated behind a Terms checkbox (UI-only — see Known
Issues).

**Blind types & pricing:** ten canonical blind types as modules (`lib/blindTypes/`, twinned
api/web), plus **Sheer** (migration 44), a `CurtainsBlindType` subclass that prices identically
to Curtains; Curtains is the one type with a genuinely divergent formula (fabric per running
metre × pleat fullness + per-panel hem allowance + a fixed installation charge). Every
type's extra inputs live in `line_items.attributes` jsonb, validated by a per-type
`.strict()` Zod schema server-side. Hardware slots (cassette/bottom rail/control/
installation) are scoped per blind type via join tables (an option with no types linked is
offered nowhere) and priced via a shared basis (per m / m² / unit / panel) interpreted in
one function. Per-blind-type saved defaults (Settings → Defaults) auto-fill a new item's
options and are what every type-change path resets through (`applyTypeDefaults`).

**Line items:** stable `uid` + `hidden` flag (hiding mutes an item everywhere — totals, PDF,
customer page, labels, cut sheet — while keeping it editable); price overrides with an
optional "show original" strikethrough and up to 10 custom `{label, price}` add-ons; a typed
panel-width shorthand (`118.5+118` = two panels) in both the single-item form and bulk-add
rows. `LineItemList`/`LineItemRow` render a 3-dot menu (Show/Hide, Duplicate, Move up/down),
an expandable detail panel, and a drag handle for reordering (`@dnd-kit`, pointer/touch only). Deleting
items — one row's Delete or the toolbar's bulk Delete — always goes through the in-app
`DeleteItemsDialog` confirmation (names a single item, counts a selection). Every other
yes/no question in the staff app (deletes, discards, stage moves, mark installed) uses the
shared in-app `useConfirm()` dialog — no browser `window.confirm` remains.

**Bulk entry/edit:** `BulkAddSheet` is the only bulk-entry path — one section per blind type
with shared per-section config, many measurement rows, one fully-specified line item per row;
usable before a blind type/material is chosen (measure first, configure later). Each
measurement row is two lines (room name + ✕ remove above; Width/Height at
`grid-cols-[3fr_2fr]` below) — split this way 2026-08-20 because the 44px "+" panel-shorthand
button reserves ~48px on the width field alone, and an even one-line split left its value
unreadably truncated on a phone. Bulk edit can change blind type (resetting to that type's
defaults) and colour, and clears a manual price override only when something that actually
feeds the price changed. A selection no longer has to share a type: only an empty or
non-blind selection is refused, and when the selected rows disagree about their type — or
none has one yet — the popup offers Blind type and Colour ALONE, revealing that type's
material/hardware dropdowns once one is picked. Picking a type always resets each selected
item onto that type's saved defaults, including items already on it, so a unified run leaves
every row identical; leaving it on "No change" over a mixed selection edits colour only.

**Documents & communications:** branded estimate/invoice PDFs (pdf-lib) with a clickable
customer-page link — on an ESTIMATE it reads "Review & confirm online" under a bold note that
the order isn't placed until the customer confirms (`customerCta`); on an invoice it stays
"View your order online". The estimate email likewise carries a "How to go ahead" step list and
a "Review & confirm your estimate" button. The link matching the app's brand blue (`#2563eb`) throughout — button,
web, and email templates now agree. Each blind's four hardware options print what they added
to the LINE beside their names on both the PDF and the public customer page
(`Cassette: Standard — $28.00`); a zero-cost option prints its name alone, and material,
colour and blind-type attributes carry no figure. The amounts come from
`apps/api/src/lib/optionBreakdown.ts` (`optionLineAmounts`) — snapshot columns back through
`describeUnitCosts`, × quantity, rounded — and reach the unauthenticated page as
`option_prices` on the public payload, never as rates or price bases. Warranty certificates issue automatically on paid-in-full
(one template: 10y products, parts-only — no workmanship cover; motorization-related products excluded by a footer note), resendable, staff-
downloadable. Payment receipt emails per payment. 13 responsive HTML email templates. The Send estimates dialog shows the CUSTOMER link (`/c/:token`) in a read-only field with a Copy button (`components/CopyLinkField.tsx`), so the page can be handed over WhatsApp/SMS instead of the app's own email; the token is minted through the existing public-link mutation, and a mint failure degrades only that field. The invoice send sheet still shows the order's customer-facing URL (`/customer/<public_token>`, no `?preview=1`) the same way, minted through `useOrderPublicToken` after the sheet opens.
Production labels (browser `window.print()`, one 3x1.5in label per unit of quantity, shop-code
hardware line). Manufacturer Copy cut sheet (aluminium 1-D bin packing, fabric 2-D shelf
packing, both keyed off live Material catalog data, overridable stock length as a what-if).

**Orders list (`/`):** status tabs + debounced server-side search, per-row Duplicate and
Delete icons (Delete confirms by order number and goes through the same
`DELETE /api/orders/:id` the order page uses), summary tiles on the
unfiltered `all` view only, and 15 orders per page on every tab with a bottom-right pager
(range label, Previous, "Page N of M", Next) that hides itself on a single page. Paging is
client-side over the tab result already fetched, so it costs no request; the rendered page is
clamped to the live page count, and tab/search changes reset to page 1. The pager reaches
only as far as the server sends — `GET /api/orders` caps at 100 rows per tab.

**Order view (`/orders/:id/present`):** the app's ONE read-only order view since 2026-08-28,
when it absorbed the separate Order Overview page (`/orders/:id/overview` is gone). Reached
from a "Present to Customer" action at EVERY stage; it saves before navigating, same tab.

One row per blind, one column per option type carrying that option's money, plus `<tfoot>`
totals per column that track a stackable filter bar (AND across option types, OR within one;
every value harvested from the order's own line items with a blind count). It also carries what
Overview did: a Note column, a Unit column with the `show_original_price` strikethrough, an
Add-ons column, an Other-items table, and Paid / Balance due. All blinds stay in one filterable
table — Overview's per-blind-type tables were not carried over.

A **Price breakdown** switch on the title row governs PER-CHOICE money only: option `+$`
amounts, their footer totals, add-on prices, and the Add-ons column. Option names, add-on
labels, Qty, Unit, Note, every line total, the footer overall and the order strip show in BOTH
states, so the page can never disagree with the estimate the customer was sent. Off on load,
not persisted; ON is the selling state. Unused option columns drop out independently of it;
hidden items are excluded; an option that adds nothing prints its bare name.

Per-option money comes from the public `BaseBlindType.describeUnitCosts()` — `calculateUnitPrice`
is the SUM of that breakdown, so a price basis is interpreted in exactly one place. Cells are
fitted to the CHARGED price (`unit_price`, not `base_unit_price`) so a price override is
absorbed into the material cell and `Σ cells + add-ons === line_total` exactly on every row —
which is why the view has an Add-ons column and no Adjustment column, and why no breakdown
column discloses an override the consultant left undisclosed. The
filter-tracking overall total and the server-authoritative order strip
(subtotal/discount/HST/total/paid/balance, never recomputed) are deliberately separate numbers.

**Material usage dialog (trigger row above the discount control at both breakpoints;
`MaterialUsageDialog.tsx`, rendered once for the page):** internal-only — never shown to a
customer, never printed, absent from the PDF, the public customer view,
`/orders/:id/present`, and `/orders/:id/overview`. **A read-only report: it writes nothing
back to the order.** One section per material, grouped by material AND rate unit (m² /
running metre, a dual-scoped material reading as two unit-qualified rows), showing that
material's total billed quantity, its CATALOG rate beside the name (`$/m²`, or `$/m` for
Curtains — a label only; nothing multiplies it out, because it is today's rate and a saved line
may have been charged an older one), and then every contributing WINDOW inline — label, blind
type when the row mixes types, measured size, `×N` for a multi-blind line, and that window's
own billed quantity. Hidden lines are dropped; preset/custom/incomplete lines are counted as
excluded rather than priced. Rows sort by descending quantity, ties alphabetical.

Every window carries a CHECKBOX, and each material row a tri-state one for its whole group.
Ticking only feeds a `Selected · N windows` bar pinned to the bottom of the dialog
(`selectedUsageTotals`, per rate unit, units never added together) — it hides nothing,
reprices nothing, selects nothing in the editor, and is never saved. Stale keys are ignored,
so a tick left on a since-deleted window cannot linger in the total.

The per-m² give-back calculators were REMOVED on 2026-09-09 (both the per-material rate boxes
and the order-wide one), with `giveBackAmount`, `rowGiveBack`, `applyGiveBackPart` and
`ORDER_WIDE_GIVE_BACK`. Their rates were session-only while the discount they wrote was
saved, so after a reload the panel could neither explain nor undo the figure in the discount
field. Fabric discounting is now done in the order's own discount field.
customer, never printed, absent from the PDF, the public customer view, and
`/orders/:id/present`. Shows billed material quantity, rate, and
material-leg revenue per material, grouped by material AND rate unit (m² / running metre),
hidden lines dropped and preset/custom/incomplete lines counted as excluded rather than
priced; a note surfaces billed-vs-measured area when minimums inflated it. Each material row
then breaks down into the WINDOWS that made it (2026-08-25): label, blind type, measured size,
`×N` for a multi-blind line, and that window's own billed quantity in the row's unit — m² for
the m²-priced types, running metres for Curtains. That breakdown is a `Per window` disclosure
that starts COLLAPSED, so the rate boxes and the give-back calculator stay on screen on a
large order. Two discounting
instruments, **both of which are pure discount math — neither touches a line item**:
- **Per material.** Each row's rate box is prefilled with the catalog rate and has a reset
  button inside it. Typing a lower rate and pressing "Discount $X" adds
  `(catalog rate − typed rate) × that material's billed quantity` to the order's fixed
  discount. A rate above the catalog rate is clamped to $0.00 with the button disabled.
- **Across the order.** A `$/m²` rate (and, only when a Curtains line is present, a separate
  `$/m` rate) applied over every material at once, plus a "Remove $X" button.

Both compose through `applyGiveBackPart`: **additive, keyed and reversible.** A second Apply
sits on top of the first, re-applying one row swaps that row's own figure rather than
stacking, Reset takes exactly that row's figure back out, and a hand-typed discount is the
base it all sits on. **The contributions map is session state** — after a reload the discount
is a plain dollar figure and Reset can no longer undo an earlier session. Applying switches a
percentage discount to fixed (discarding the percentage), with a warning. Using both
instruments on the same fabric double-counts it; the dialog warns in red.

Backed by a new public `BaseBlindType.describeMaterialUsage()` (both twins) alongside
`describeUnitCosts`, which Curtains overrides to report running metres; deliberately NOT the
source of `materialCost` (bit-identity risk to historical orders) — the two are held
together by a consistency test in both `pricing.test.ts` suites instead. See
`knowledge/history/engine_features.md`, 2026-08-22 (two entries) and 2026-09-09, for the full
rationale.

**Settings/catalogs:** Materials (per-blind-type, many-to-many linking), cassette/bottom-rail/
control/installation option catalogs (scoped per type, price + basis), per-type defaults,
company info + logo, Terms & Conditions, e-Transfer details.

**Platform:** installable PWA (`display: standalone`, derived icon set from one source SVG);
pull-to-refresh in standalone mode (query invalidation, never a hard reload); one responsive
shell for every width (collapsible rail at `md+`, full-screen overlay below, one
`.page-container` fluid track); calendar surface over the installation/estimate-visit
scheduling domain, whose two under-grid sections list UPCOMING appointments only (an entry
leaves once its 1-hour window has ended; the month grid's chips and the paginated "See All"
page keep the past ones) and whose appointment-detail page carries an "Add order" shortcut
(`/orders/new?customer=<id>`, pre-fills the customer via `useCustomer`); Photon address
autocomplete live on both customer-entry surfaces (`ADDRESS_SEARCH_ENABLED = true` in
`AddressAutocomplete.tsx`), dormant after a suggestion is picked until the field is edited.

**Notifications (staff alerts):** sidebar bell → `/notifications`, newest first, 15 per page.
Written best-effort (never blocks the event) on customer confirm, customer edit request, and every
ingested e-Transfer (applied or pending); order alerts link to the order, payment alerts don't.
Table `notifications`, migration 43. No read/unread state. Website leads add `lead_received` (migration 52).

**Website leads (branch `feat/website-lead-form`, migration 52 applied by hand, migration 53 not applied, not
deployed):** the embeddable Free Estimate form (`apps/web/public/embed/lead-form.js`) posts to `POST /intake/lead`;
each lead is linked to the email-matched customer (which is never written to, since Plan 5) or creates one; staff
alert row + shop email; `/leads` page with New / Handled / All filters and a sidebar count. Row icons: Propose visit
(thank-you email with a proposed in-home estimate time → `proposed` estimate appointment → lead handled), Handled,
Delete. The Inbox list has the same Handled / Delete icons.

## What's Left / Known Issues
- **Toronto dates:** `torontoDateISO(n)` with a non-zero offset can land one day off within about an hour of local
  midnight on a daylight-saving weekend (it adds whole 24-hour days). No current caller is affected; fix it before
  using an offset near midnight. Estimates expired a day early before 2026-11-30 stay expired until their expiry
  date is edited.
- **Text size:** at Extra large on 1024–1279px screens the Orders-list stat tiles truncate five-digit amounts;
  the app has not been walked page by page at Extra large.
- **Website leads:** apply migration 53 with the API deploy (52 is already applied), then deploy the web, paste the snippet into WordPress (Elementor HTML
  widget on `/free-estimate/`; exclude `lead-form.js` from JS-delay/combine optimisers), then submit one real test
  lead, propose a visit to yourself and confirm it, then delete the lead and the test visit. Never run tests
  against the live DB. Optional later: Turnstile (`TURNSTILE_SECRET` + `data-sitekey`), visitor auto-reply, UTM
  capture.
- **Dual Shades: migration 51 is applied (2026-11-03); deploy the Worker, then the web, promptly** — until then
  the deployed build offers Dual Shades but prices it with the default single-fabric formula. Not yet exercised in a real
  browser against a backend; v1 limits listed in the history entry (front-only labels/PDF material, no bulk-edit
  back fabric, doubled control shown beside one control name).
- **Incomplete draft items is not merged to main or deployed, and the merged build has never been seen in a
  browser.** The local app talks to the live Supabase project, so the editor chip, total note, Present "To be
  decided", list badges, the send picker's Incomplete row and the leave guard are verified by tests only (the
  pre-merge UI also in a throwaway harness). The leave guard does not intercept the browser Back button
  (accepted limit). Deploy order follows main's: migration 50, then the API, then the web.
- **Estimate revisions not deployed; migration 50 NOT applied.** Apply
  `20261026000050_order_revisions.sql`, then deploy the API, then the web. Orders already `sent`
  have no revision (no backfill): their customer page stays live and the staff banner says
  "Sent before revision tracking — next send creates Rev 1". The send -> banner -> "updated"
  email -> customer version view -> restore flow has not been driven end to end.
- **Legacy-data Phase 0 code not deployed:** migration 49 (catalog `archived_at`, `line_items`
  FKs → RESTRICT) IS applied and the price-lock backfill has run (28 items / 6 orders frozen,
  2026-10-25). The archive-on-delete API and the web filters are not deployed: until the API
  ships, a Settings delete of a row any line item uses fails with a raw FK error (safe — nothing
  is rewritten), and an unused row is still hard-deleted. Phases 1–4 of
  `docs/legacy-data-audit.md` are not started.
- **Multiple estimates per customer is not deployed** (merged to local `main`, not pushed).
  Migration 47 IS applied (2026-10-22). The staff Estimates/Orders pages and the `/c/:token`
  page have not been exercised in a browser against real data yet (only the signed-out
  checks: `/c/<unknown>` shows "Estimate not found", staff URLs redirect to login).
- **Titan inbox not live:** migration 45 IS applied (2026-10-21; note the project's migration
  history table stops at `blind_type_defaults` although 39/43/44 exist — they were applied
  without being recorded), but `TITAN_IMAP_USER` / `TITAN_IMAP_PASSWORD` are not set; the sync has only run against fakes. Quote trimming was
  tuned on synthetic samples — check a few real Titan replies after the first live sync and add
  any miss to `quoteTrim.test.ts`. The attachment list can be incomplete for messages over 5 MB
  (only the first 5 MB is fetched).
- **Migration 43 (`notifications`) is not applied** to `lgbxxlwsdeuhdgzrjjen`. Until it is,
  the Notifications page errors and the confirm / edit-request / webhook writers log a failed
  alert insert (their own action still succeeds). The page has only been seen in a mocked harness.
- **The Material usage dialog has never been rendered inside the real order page.** This is
  a harder blocker than the general "no real device" gap below: the dev server boots, but
  `apps/web/src/lib/supabaseClient.ts` throws `Missing VITE_SUPABASE_URL or
  VITE_SUPABASE_ANON_KEY` at module init because no `apps/web/.env` exists in this
  worktree (only `.env.example`), so the app never renders past a blank page — no login
  screen, no route, nothing to click at all. The code passed type-check, both
  `pricing.test.ts`/`materialUsage.test.ts` suites, and lint (0 errors, 0 warnings), and the
  dialog itself has been driven in a throwaway component harness (see below) — but no one has
  seen the trigger row in the real totals rail, the mobile totals card, or a save round-trip.
  Needs
  `apps/web/.env` populated (`VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` for project
  `lgbxxlwsdeuhdgzrjjen`) plus a valid login and `apps/api/.dev.vars` before this can be
  driven end to end.
- **No real device has ever driven the app itself.** Every staff route sits behind
  `ProtectedRoute`, so verification to date is types + tests + production builds, occasionally
  a signed-in desktop-Chrome session, or (three times: twice 2026-08-20, again 2026-08-28) a
  throwaway component-level Vite harness — for the bulk-add row, for the Order Presentation
  table and filter bar, and for the merged order view's blinds table, other-items table and
  breakdown toggle — never the live app on a real phone/tablet. `apps/web/.env` does not exist
  in this worktree, so the full app renders blank locally and a harness is the only way to get
  these components on screen. This is the standing gap behind nearly every "verify before field
  use" note below. The order view's own SHELL (data fetch, order-total strip with Paid/Balance,
  print layout) has still never been rendered at all; only its child components have.
- Bulk-add's newest UI still has real gaps beyond the row-width fix above: the live
  panel-shorthand split has not been tried on an actual iOS decimal keypad, and the card/row
  contrast pass and wider popups have never been rendered and looked at by a human or an
  agent, in-app or otherwise.
- White input fill (`#ffffff`) against the sunken measurement-row background (`#f1f2f5`) is
  only 1.12:1 contrast — flagged, not yet addressed.
- No `KeyboardSensor` on line-item drag reorder (pointer/touch only); the row menu's Move
  up/down is the only keyboard/screen-reader reorder path.
- No API route test for `GET`/`PUT /api/settings/blind-type-defaults`.
- Defaults page: a sibling field's already-in-flight PUT can still land a stale value if
  another field's save is rejected mid-request (partial mitigation via `pendingWrites` +
  `nextDraftForSave`).
- Terms acceptance on the customer page is a UI gate only — no `terms_accepted_at`, no
  snapshot of which terms text was shown at confirm time.
- `OrderDetail.tsx` (~3,170 lines) and `apps/api/src/routes/orders.ts` (~2,220 lines) are
  well past the 800-line file-size guideline — standing violations to reduce opportunistically
  (AI_GUIDELINES §6/§8), and have grown since first flagged rather than shrunk.
- Address autocomplete is fully built but off by a single flag — re-enabling needs a
  deliberate call, not code work.
- Live email delivery, live e-Transfer webhook matching, and printed labels on physical
  hardware have working code paths and tests but no confirmed real-world run on record.

## Decision Evolution (durable, still governing)
| Decision | Why |
|----------|-----|
| Server-authoritative money | Client sends measurements + catalog option ids only; the Worker fetches prices, snapshots them, computes every total. Zod schemas reject client-supplied money fields. |
| No anon RLS on business tables | Public estimate reads go only through the Worker (service-role, token lookup); the anon key grants zero data access. |
| Snapshot pricing on line items | Material/hardware names + prices are stored at save time so a later catalog edit or rename never rewrites a historical order's total or printed name. |
| Hardware scoping is DATA, not code | Which slots a blind type uses lives in `<catalog>_blind_types` join tables, so the shop can turn a slot off per type from Settings with no deploy. Empty links = no types offered (opposite of Materials' "empty = every type" convention — both conventions are deliberate and both are live). |
| Per-option price basis | How a hardware option is charged (per m / m² / unit / panel) lives on the catalog row, interpreted by one function — not hardcoded per type. |
| pdf-lib, not @react-pdf | @react-pdf's WASM cannot run in workerd. |
| UNIQUE order_number + retry | Count-based generation can race under concurrent saves. |
| Email-then-persist | Any status change that announces something by email persists only after the send succeeds, so a bounced email never leaves the record claiming it went out. |
| Status before freeze | A send marks a draft `sent` before freezing its prices, so a half-written row is locked, never an unlocked `draft` holding figures the customer has already been emailed. |
| Twin api/web modules | `pricing.ts`/`totals.ts`/`blindTypes/*`/etc. are mirrored files with mirrored test suites — the shared-package refactor was deliberately deferred; the mirrored suites are the drift alarm. |
| Catalog seeds must be identities | Pricing recomputes server-side on every save, so a newly seeded value (multiplier/price) applies retroactively to old orders on their next save — seed 0/1, let the shop set real values. |
