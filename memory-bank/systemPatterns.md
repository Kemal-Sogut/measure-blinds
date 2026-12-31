# System Patterns

## Architecture
- **Monorepo** — pnpm workspaces with `apps/web` (frontend) and `apps/api` (backend)
- **Frontend** — React SPA with client-side routing (React Router v6)
- **Backend** — Cloudflare Workers edge functions (Hono.js framework)
- **Database** — Supabase PostgreSQL with Row Level Security on all tables
- **Auth flow** — Supabase Auth (frontend) → JWT → Worker verifies via JWKS

## Key Technical Decisions
| Decision | Rationale |
|----------|-----------|
| Worker as API gateway | Frontend never calls Supabase directly for data; all goes through Worker with service role key |
| RLS on every table | RLS enabled with NO client-role policy (migration 54 dropped them all and revoked `anon`/`authenticated` table and sequence privileges); the Worker's service role is the only data path, and `/api/*` additionally requires a `profiles` row |
| Staff allow-list in `profiles` | `/api/*` needs a verified session token AND a `profiles` row (403 non-staff, 503 if the list cannot be read; positive-only 60 s per-isolate cache, `lib/staffAccess.ts`). To add staff: create the auth user in the Supabase dashboard, insert their id into `public.profiles` (role `admin` or `consultant`); live on the next request, no redeploy. Sign-ups are disabled in the dashboard |
| CORS origins matched exactly | `lib/corsOrigin.ts` compares origins exactly; optional `ALLOWED_ORIGINS` Worker var |
| Order save is ONE Postgres function | update + wholesale line-item replace + `content_version` check in a single transaction; column lists come from `pg_attribute`, so a new `line_items` column needs no function change |
| `torontoDateISO()` is the only source of "today" | The shop's calendar is Toronto's; the UTC date is a day ahead every evening. Date-only values stay plain `YYYY-MM-DD` strings. Enforced by a source-scanning test (`lib/torontoToday.test.ts`); `lib/paymentDuplicate.ts` is its one pinned exemption (day counting, no clock read) |
| Client-side live pricing | Immediate feedback on keystroke; Worker recalculates authoritatively on save |
| Snapshot pricing on line items | Material/cassette/control/installation prices stored on line item at creation time to prevent retroactive price changes |
| Price lock from send onward | Sending an estimate quotes a price, so each item freezes its calculated price (`locked_base_price`) plus a fingerprint of the inputs behind it (migration 39) at the send (`POST /api/customers/:id/send-estimates`), not at confirmation. Saving re-uses the frozen figure while the fingerprint matches; only an item whose OWN pricing inputs were edited is re-priced and re-locked. `draft` is the only live-priced status, and returning an order to draft is the only thing that releases a lock |
| Dismissal stores the figure, not a flag | A price-update notice is dismissed by recording the figure staff acknowledged (`quoted_notice_ack_*`, migration 48), on the ORDER rather than per device. Hidden while today's figure still equals it, so a SECOND move speaks up again; cleared by the next send. `POST /api/orders/:id/dismiss-price-notice` carries no figure — the Worker reads what the order holds |
| Quoted stamp, written by a SEND only | `line_items.quoted_base_price` + `orders.quoted_total` (migration 48) record what the customer was LAST SENT, which the price lock cannot — a save re-locks an edited item at its NEW figure. A send overwrites them (the reset), a stage reached without a send fills only what is null, and a save carries them across by `uid`. The editor's price-update notices are the difference between these and today's figures |
| Hardware requirements apply only to an item being QUOTED | A slot added to a blind type must not reach back into estimates already sent on it. An item already on a price-locked order is exempt while its lock holds, or if it never had one (pre-migration-39); an item whose lock BROKE, and any line added since the send, are held to today's rules. `isAlreadyQuoted` (web) and `prior` in `resolveLineItems` (Worker) are the twinned halves |
| Catalog rows are archived, never deleted | Historical line items name catalog rows by id and that id feeds the price-lock fingerprint, so a delete (formerly `ON DELETE SET NULL`) rewrote quoted orders. Since migration 49 a Settings DELETE sets `archived_at` + `active = false`, `line_items` FKs are RESTRICT, list endpoints keep returning archived rows (the editor prices old items from them) and the Settings pages hide them (`liveCatalogRows`) |
| Enum-like DB values are parsed, not cast | `price_basis` goes through `isPriceBasis` (`PRICE_BASES` in both `blindTypes/base.ts` twins) at every read: the Worker refuses the save, documents leave the leg off, the preview shows no price. A cast would have priced an unknown basis as NaN |
| Per-option price basis | How a hardware option is charged (per m / m2 / unit / panel) lives on the catalog ROW, not in the formula; one function interprets it |
| Catalog scoping join tables | Which hardware slots a blind type uses is DATA (`<catalog>_blind_types`), not a code constant — the shop switches a slot off per type from Settings without a deploy |
| UUID public tokens | Unguessable tokens for customer view URLs — no auth required, token acts as capability; a token is replaced when the order's customer changes, and a `draft` is never served on `/public` — staff preview through `GET /api/orders/preview/:token` (one builder, `lib/publicEstimate.ts`) |
| Public route limits | `/public` and `/intake` each have their own rate-limit binding (`PUBLIC_LIMITER`, `INTAKE_LIMITER`; in-memory fallback locally) and a 32 KB body cap (`/api` 4 MB). Internal failures go through `publicFailure` (`lib/publicErrors.ts`): logged, generic text to the caller |
| No anon RLS on estimates | Public estimate view served only by the Worker (service role, single-row lookup by token); anon key grants zero data access, preventing enumeration |
| DB-enforced order_number uniqueness | Count-based generation can race under concurrent saves; UNIQUE index + Worker retry makes duplicates impossible |
| Session-sourced API tokens | `apiFetch` asks supabase-js for the current token per request (auto-refresh); tokens are never manually persisted |
| Vitest on money math | `pricing.ts`/`orderNumber.ts` (and later `totals.ts`) are pure functions; tests lock the formulas against silent drift |

## Design Patterns
- **Single Responsibility per File** — Each `.ts`/`.tsx` file has one clearly defined purpose
- **Barrel exports** — Types and hooks use index.ts barrel files
- **Thin entry points** — `main.tsx` and `index.ts` delegate all logic to modules
- **Zod validation** — All Worker inputs validated with Zod schemas before any DB operation
- **Optimistic UI** — TanStack Query with optimistic updates for settings CRUD

## Component Relationships
```
App.tsx → Router → Pages → Components
                 → Hooks (useAuth, useQuery...)
                 → Lib (api.ts, pricing.ts, orderNumber.ts)
                 → Types (index.ts)
```

## Order lifecycle & payments (2026-07-04)
- **Entity rename:** `estimates → orders`, `estimate_date → order_date`,
  `line_items.estimate_id → order_id`. An estimate/invoice is only the generated document.
- **Statuses:** draft → sent → awaiting_payment → in_progress → ready → installed
  (+ expired). Transitions live in `routes/orders.ts`; each is DB-guarded (e.g. confirm
  updates only a `sent` row). `unconfirm` (awaiting_payment→sent) is user-only and refused
  once a payment exists. Recording the first payment advances awaiting_payment→in_progress;
  `/ready` (in_progress→ready) and `/installed` (ready→installed) are user actions.
- **Installation scheduling:** once `ready`, the user proposes a time (`/install/propose`,
  ready-only) which emails the customer a one-hour arrival window [install_time, +1h] on
  install_date and a link to the token'd public page. The customer confirms
  (`/install/confirm`) or requests another (`/install/request`, optional note). This lives
  in `install_status` (unscheduled/proposed/confirmed/change_requested) independent of the
  order status; the customer can respond but can never reverse the order confirmation.
  Reaching `installed` remains a deliberate user action.
- **Payments ledger:** `payments` table (one order → many payments). Balance is DERIVED
  (`total − Σamount`), never stored, so it can't drift. `amount_paid` is attached to API
  responses by the Worker (summed server-side). Payments may be recorded at ANY
  post-confirmation stage (awaiting_payment / in_progress / ready / installed); the Record
  Payment sheet opens with an empty amount.
- **Document type:** the PDF is an Estimate until the first payment, then an Invoice
  (`docType` in `lib/pdf.ts`); the send flow always emails an Estimate.

### Reversing a confirmation has one owner
`lib/confirmationReversal.ts`. A route that can take an order below `awaiting_payment` spreads `CONFIRMATION_CLEARED`
into its update, and either refuses while a payment is recorded (`/unconfirm`, an accepted cancellation request) or
calls `takePaymentsOff` last before that update (`/status`, `/revert`). A new column that describes one confirmation
belongs in that constant. A `pending` or `dismissed` e-Transfer can carry `order_id`: the order it came off, never a
link to a payment. Any route that takes an order out of draft calls `ensureTermsSnapshot` before `stampSent`.

### Money-triggered side effects live in `lib/` (added 2026-08-02)
Payments reach an order through TWO doors — `POST /orders/:id/payments` (a consultant) and
`POST /webhooks/etransfer` (the Gmail Apps Script). Anything that must happen "when money
lands" therefore belongs in a `lib/` helper called after `recordOrderPayment` from both, never
inline in one route. `lib/payments.ts` set the precedent; `lib/warrantyIssue.ts` follows it.
Two rules for such helpers:
- **They never throw.** The payment is already committed by the time they run, so a failure
  must come back as a value the caller logs — a bounced email must not turn a recorded payment
  into a failed request, and the webhook must not answer non-2xx and invite a retry of an
  already-applied transfer.
- **They own their own idempotency**, because both doors can fire for the same event. The
  warranty uses `orders.warranty_sent_at`.

Both doors take a database-enforced claim BEFORE writing a payment. The webhook inserts the `etransfers`
row first (UNIQUE Gmail message id, required), the staff route flips a pending transfer with a guarded update
(`lib/etransferClaim.ts`), and a manual payment carries `payments.client_key` so a repeated submit records
nothing new. Deleting a payment that came from an e-Transfer returns the transfer to pending through
`lib/paymentDelete.ts`, which fails closed and puts the transfer's link back if the delete fails.

Neither door's claim can see the other door, so `lib/paymentDuplicate.ts` also checks whether the order already
has a payment of exactly the same amount, dated (`paid_on`) within `DUPLICATE_DATE_TOLERANCE_DAYS` (3) days of the
new one, that came in the OTHER way (an `etransfers` row linking to a payment marks it as an e-Transfer payment).
Dates, not creation time, because a deposit and its balance are often the same amount but weeks apart. Three
places use it: the webhook leaves a matched transfer pending, with a line on the order and a "held for review"
alert, when it finds a hand-entered match or cannot check; the staff route answers 409 `possible_duplicate` for a
hand-entered payment that matches an e-Transfer payment, and for applying a pending transfer that matches a
hand-entered one, until the request carries `confirm_duplicate: true` (the `client_key` replay check runs first).
A confirmed duplicate is logged as a separate payment confirmed after a warning. The check only hands the decision
to a person; it never deletes or merges.

## Calendar surface (2026-07-06)
A read-only presentation layer over the existing installation-scheduling domain — no
new lifecycle or schema. `GET /api/orders/calendar?from=&to=` (Zod-validated inclusive
date range) returns lightweight `CalendarEvent` rows (mirrors the list route's
`.select()` shape) for orders with an active `install_status`. **Must be registered
before `GET /:id` in `routes/orders.ts`** — Hono matches routes in registration order,
so a param route registered first would swallow `/calendar` as `id="calendar"`.
`pages/calendar/CalendarPage.tsx` is a thin composition root (month state + wizard
open/day state) delegating to `MonthGrid.tsx` (pure grid) and
`InstallProposalWizard.tsx` (strict 3-step Day→Time→Ready-order flow). The wizard
submits through the SAME `useProposeInstallation` mutation used by `OrderDetail.tsx` —
there is no separate "quiet" scheduling endpoint; creating a proposal from the calendar
always emails the customer. `useCalendar.ts` follows `useOrders.ts`'s direct-import
convention (not added to the `hooks/index.ts` barrel). Calendar is a 5th item in both
`Sidebar.tsx` and `BottomNav.tsx` (Home, Customers, Orders, Calendar, Settings).
(As of 2026-08-03 `BottomNav.tsx` no longer exists; nav items live only in `Sidebar.tsx`.)

## Order activity log & always-editable orders (2026-07-06)
- **Editability:** an order's customer/dates/line items can be edited (and saved via
  `PUT /:id`) at ANY lifecycle stage, not just draft/sent. This is distinct from
  send/confirm eligibility (`EDITABLE = ['draft','sent']` still gates whether an
  estimate can be (re)sent or the order (re)confirmed) — editing line items and
  advancing the lifecycle are separate concerns.
- **Activity log:** `order_logs` (order_id FK cascade, `message` text, `created_at`) is
  an append-only trail written by a best-effort `logOrderEvent()` call at every
  mutation point in `routes/orders.ts`. It is diagnostic/display-only — logging
  failures never fail the mutation they describe, and there is no update/delete path.
  `GET /:id/logs` returns newest-first; the web `useOrderLogs` hook is invalidated by
  the same `useCacheOrder` callback every lifecycle mutation already uses.

## Customer-raised side conversations (2026-07-21, widened 2026-08-26)
Two shapes now exist for "the customer asks staff for something from the token'd public
page", and the choice between them is a modelling decision, not a style one:
- **One optional side-conversation per order → COLUMNS on `orders`.** The cancellation
  request (migration 27) is `cancel_requested_at` + `cancel_request_note`; there is only ever
  one, either answer clears it back to NULL, and `order_logs` keeps the history.
- **A collection → its own TABLE.** Edit requests (migration 41) are
  `order_edit_requests` rows, several of which can be open at once and each resolved
  independently via a `resolved_at` stamp that is set once and never cleared.

Both share the invariants that make them safe on an unauthenticated surface: the customer
writes ONLY free text, never a status/line item/money field; the request is accepted only in
the window where it makes sense (cancellation: `awaiting_payment` with an empty ledger; edit:
`sent`), re-read server-side rather than trusted from the page; the customer's note is never
interpolated into the activity trail; and staff answer from `/api/*`, never the public group.
They differ on email by design — a cancellation emails the shop, an edit request does
not, because an edit request is not time-critical. Both add an alert to the Notifications page.

The STAFF-side colour is load-bearing: the cancellation banner is red because it must be
answered before anything else proceeds, and the edit-request card is amber precisely so that
distinction survives. Two red cards would flatten it.
- **Request actor:** `index.ts` wraps `/api/*` in `runAsActor` (`AsyncLocalStorage`); `logOrderEvent` reads it, so no
  call site passes the user. Customer, cron and webhook entries have no actor.
- **On-device order drafts:** `orderDraftStore.ts`. Only a save, Discard, a deliberate sign-out or 7 days remove one;
  an ended session must not. `baseVersion` keeps the save-conflict check honest after a restore.
- **Bookings are refused before any email** (`refuseBooking` in `lib/visitClash.ts`, shared by appointments and leads).
- **Removing a visit is announced:** `lib/appointmentCancel.ts` emails the customer first (the appointment
  route refuses to delete if the send fails). Order stage changes drop the visit WITHOUT an email, on purpose.

## Expandable/collapsible sections (2026-07-07)
No accordion component existed anywhere in `apps/web/src` before the customer-view
Terms & Conditions section — the pattern is a local `useState<boolean>` toggled by a
`<button aria-expanded>` header (title + a rotating chevron `<svg>` reusing
`PageHeader.tsx`'s stroke-icon style: `stroke="currentColor" strokeWidth="1.9"`,
`rotate-180` via a `transition-transform` class when open), with the content only
mounted while open. See `pages/customer-view/CustomerView.tsx`'s TERMS & CONDITIONS
section as the reference implementation for future collapsible UI.

## Blind-type modules + per-type Materials (2026-07-12, widened 2026-08-09 and 2026-08-10)
- **Class hierarchy (twins):** `apps/{api,web}/src/lib/blindTypes/` (named `calculators/`
  until 2026-08-09) — a concrete `BaseBlindType` holds the shared "main" formula (material +
  cassette + bottom rail + control with the width/height minimums) exposed via granular
  override hooks (`materialCost`, `cassetteCost`, `bottomRailCost`, `controlCost`,
  `applyWidthMinimum`, `applyHeightMinimum`). Each of the twelve canonical types (the original ten, Sheer and Dual Shades) has its own
  file that `extends` the base. Nine still inherit it unchanged; **Curtains overrides
  `calculateUnitPrice` outright (2026-08-10)** because its shape genuinely differs — fabric
  is priced per running metre × pleat fullness and height does not enter at all, so no
  granular hook could express it. That remains the exception: prefer the smallest hook, and
  fork `calculateUnitPrice` only when the formula's SHAPE changes, not its coefficients.
  (2026-07-12) **Sheer (2026-10-10) subclasses `CurtainsBlindType`** and only relabels — so
  "prices like Curtains" checks are `instanceof CurtainsBlindType`, never a name compare.
- **Dual Shades (2026-11-03)** is the twelfth type: area x (front + back rate), with the control and
  bottom-rail legs DOUBLED in `describeUnitCosts` (cassette/installation once). Front fabric is the ordinary
  `material_id`; the back fabric is a `catalogRefs` entry on `materials`, required through `requiredAttributes`.
  Two extension points came with it:
  - **`BaseBlindType.displayOnlyKeys`** (twins): attribute keys excluded from the price-lock fingerprint
    (`back_color`), so editing them never breaks a confirmed order. The locked-line branch of `resolveLineItems`
    carries them through from the payload (`lib/lockedAttributes.ts`); without that an edit is silently
    dropped. A display-only key must NEVER feed a cost hook.
  - **Any `materials` catalogRef is an extra fabric in Material usage** (`materialUsage.ts`): it gets its own row
    at the SAME usage quantity as the front fabric, no per-type branch. Lines carry `windowKey` so the dialog
    counts windows (`selectedWindowCount`), not lines.
  - **`draftDisplayAttributes`** (`lineItemDrafts.ts`) resolves catalog-ref names via `catalogResolver` before
    `describeAttributes`; editor rows/detail lines must use it, because the snapshot name keys do not exist
    client-side until saved. Write-up: `knowledge/history/engine_features.md` 2026-11-03.
- **A blind type owns more than a formula (2026-08-09).** `BaseBlindType` also carries
  `attributeSchema` (a `.strict()` Zod contract for that type's extra inputs; base accepts
  only `{}`), `defaultAttributes()`, and `describeAttributes()` → `{label, value}[]`. The
  formatter is deliberately React-free because `apps/api/src/lib/pdf.ts` runs on the Worker.
  Every display surface renders through it, so labels cannot drift between the PDF, the
  customer page, the manufacturer copy and the order rows.
- **Per-type inputs live in one `line_items.attributes` jsonb column** (migration 29), not a
  column per field. The Zod schema is the contract, enforced server-side before the write,
  because jsonb gives no DB-level type checking. Validation is TWO-STAGE: the payload schema
  takes a loose `z.record` (Zod cannot branch on the sibling `blinds_type`), then
  `resolveLineItems` re-parses through the type's own strict schema — an undeclared key is a
  400, never a silent store.
- **A type's PRICE INPUT that lives in a catalog: `catalogRefs` (2026-08-10).** When a
  per-type input is a row in a priced catalog (a pleat's fullness multiplier, an
  installation charge), the client must never send the number. The type declares
  `catalogRefs: {attrKey, table, valueColumn, nameKey, valueKey, noun}[]`; the client sends
  only `attrKey` (an id) and `attributeSchema` deliberately does NOT declare `nameKey` or
  `valueKey`, so a client that sends one gets a 400 from the same `.strict()` gate. After
  the parse, `resolveCatalogRefs(attrs, resolve)` writes the row's name and value into the
  blob, ALWAYS overwriting. Ordering is the whole safety property: parse proves the client
  sent no price, the overwrite puts the real one in.
  - `resolveLineItems` collects ids and queries once per referenced table, driven entirely
    by the declaration — no branch on `blinds_type` anywhere in `orders.ts`.
  - The web preview satisfies the same `CatalogResolver` from the TanStack Query cache, so
    the keystroke price and the server agree. `lineItemDrafts.ts` holds the ONLY table-name
    → list mapping on the client; the twins must not know how either side stores catalogs.
  - `inputKeys()` (the schema's declared keys) is what lets the client strip snapshot keys
    back out of a re-opened draft. Without it the round trip fails the strict parse and the
    options vanish on the second save — see `bug_fixes.md` 2026-08-10.
- **SETTINGS decides which shared hardware a type uses, not the type (2026-08-11).**
  Superseded `requiredCatalogs`, which was deleted. Cassette / bottom rail / control /
  installation options each carry the blind types they are offered for
  (`<catalog>_blind_types` join tables, migration 35), and a type uses a slot iff at least
  one ACTIVE option is linked to it. The Worker requires an id for each slot in use and
  REJECTS one for a slot that is not — a stored id for a slot with no formula would be
  named on every document while contributing nothing to the price. All four ids are
  therefore nullable in the payload schema, and ONE rule drives four client paths: the save
  guard, the price preview, `BlindTypeSelect` (clears an id the new type does not use) and
  bulk edit. Miss one and switching type makes the order unsavable.
  - The rule lives twice — `apps/api/src/lib/optionScoping.ts` (reads Postgres) and
    `slotsForType` in `lineItemDrafts.ts` (reads the TanStack cache). Untwinned by
    necessity; they must still agree.
  - EMPTY MEANS NONE, the OPPOSITE of `material_blind_types` (no links = every type). Both
    conventions are deliberate and both are live.
  - The rule is LIVE, so linking a new option makes that slot required for the type at once —
    including for items quoted before it existed, which is what broke Present to customer in
    `bug_fixes.md` 2026-10-25. Since then the requirement is enforced only on an item being
    QUOTED (`isAlreadyQuoted` / `prior`); a FIFTH client path to keep in step.
- **Billed material quantity is a first-class blind-type concept (2026-08-22), alongside
  `describeUnitCosts` (2026-08-20).** `BaseBlindType.describeMaterialUsage(item)` returns
  `{ unit: 'sqm' | 'running_m'; quantity; measured }` for ONE blind, on the same minimised
  dimensions `materialCost` charges — `quantity` is billed (minimums applied, matches the
  material leg's own money), `measured` skips the minimums and is reporting-only. Nine types
  inherit the base `sqm` formula; Curtains overrides it to report `running_m` (width minimum
  only, pleat fullness applied before the hem allowance is added, mirroring `materialCost`'s
  own shape). It backs the internal Material usage panel
  (`apps/web/src/pages/orders/MaterialUsageDialog.tsx` + `materialUsage.ts`) — never the PDF,
  the customer view, or `/orders/:id/present`.
  - **A material row and its per-window breakdown are ONE reading, not two (2026-08-25).**
    `MaterialUsageRow.lines` is built by pushing the same `describeMaterialUsage` quantity the
    row accumulates, in the same loop pass. Nothing recomputes a per-line figure from the row,
    and nothing recomputes the row from its lines — which is why the sum identity holds
    exactly, why a ticked subset can be totalled from the lines alone, and why adding a figure
    to one means adding it to the other in that one place. Since 2026-09-09 the row and its
    lines carry QUANTITY only, plus the row's display-only catalog `rate`: `amount` and
    `measuredQuantity` were dropped with the give-back calculators they existed for. The unit
    is `row.unit` throughout, so the m²/running-metre split needs no per-type branch in the
    dialog.
  - **It is held consistent with `materialCost` BY TEST, not by construction.** The tempting
    refactor — deriving `materialCost` from `describeMaterialUsage(item).quantity × rate` —
    was deliberately rejected (design §4.2,
    `knowledge/specs/2026-08-21-material-usage-discount-design.md`): `(W × H × price) /
    10000` and `((W × H) / 10000) × price` are not bit-identical in IEEE-754, and
    reassociating the material leg could move a stored cent at a half-cent boundary on a
    production system with historical orders — the same hazard `HARDWARE_LEG_ORDER` exists to
    contain. Instead, both `pricing.test.ts` suites carry a case table asserting
    `describeUnitCosts(item).material ≈ describeMaterialUsage(item).quantity × rate`; deleting
    that test removes the ONLY guard against the two drifting apart. Any future blind type
    that overrides `materialCost` MUST also override `describeMaterialUsage` AND add a row
    to the `CASES` table in both `pricing.test.ts` suites — that table is hand-maintained,
    not derived from the registry, so an eleventh type with a divergent `materialCost` and
    no new `CASES` row drifts silently rather than failing the test.
- **The Material usage panel READS; it never writes (2026-09-09).** The dialog reports
  quantities, plus each material's catalog rate as a label beside its name — and no control
  that changes the order. The rate is printed against the ROW's unit (`$/m²`, `$/m` for
  Curtains) and is never multiplied by the quantity next to it: it is today's catalog figure
  taken from the draft, so a derived revenue number would contradict a price-locked or
  long-open order whose lines were charged an older rate. Its
  per-window checkboxes feed one number, the `Selected · N windows` total at the bottom of the
  dialog, and are session-local, unsaved, and invisible to every other part of the page
  (`materialUsagePicks` in `OrderDetail`, deliberately NOT the `selected` set that drives bulk
  edit). A checkbox on this panel that acted on a line item would be the most surprising
  control on the page; keep it that way.
  - **The give-back calculators were removed, not relocated.** Until 2026-09-09 this dialog
    composed a discount out of typed per-m² rates via `applyGiveBackPart`. The rates were
    session state while the money was saved onto the order, so a reload left a discount the
    panel could neither explain nor take back, and Reset silently no-opped. Anything that
    turns fabric quantity into money again must persist its own basis with the order first —
    an earlier iteration that wrote per-line `unit_price_override` was already rejected for
    consuming the field consultants price by hand.
  - **Selection is keyed by line-draft key, and a key the summary no longer carries is
    ignored.** `selectedUsageTotals` walks the summary rather than the set, and
    `allUsageLineKeys` builds "Select all" from the summary too, so a window deleted or edited
    into an unpriceable state while the dialog is open drops out of the tally instead of
    haunting it as a phantom quantity.
- **One column can mean two things, keyed by type (2026-08-10).** `materials.price_per_sqm`
  is dollars per m² for every type except Curtains, where it is dollars per RUNNING METRE.
  Accepted deliberately over a second column; the mitigation is that `MaterialsForType`
  relabels every affected string when the type resolves to Curtains. Any future reuse of a
  shared column must carry the same UI-level relabel, or the number gets entered wrong.
- **Catalog seeds must be identities (2026-07-29, generalised 2026-08-10).** Pricing is
  recomputed server-side on every save, so a newly seeded catalog value applies retroactively
  the moment an old order is re-saved. Seed the identity for the operation — `0` for anything
  added, `1` for anything multiplied — and let the shop set real values in Settings.
- **Dispatch by snapshot name:** line items store `blinds_type` as free text, so
  `registry.ts` resolves it with `normalizeBlindType` (lowercase, alphanumerics only, trailing
  "blind" stripped) → "Roller Blind" and "Roller" both map to Roller; unknown/empty falls back
  to the base default so pricing never throws. `getBlindType(name)` returns the instance
  (called `getCalculator` before 2026-08-09).
- **pricing.ts is a façade:** keeps `calculateBlindUnitPrice` (type-agnostic default, used by
  the shared money-math tests) and adds `calculateBlindUnitPriceForType(blindsType, inputs)`
  used by `resolveLineItems` (api) and the editor's live preview (web). The api and web sides
  remain twins — change both, and both `pricing.test.ts` suites.
- **Forms are per type too (2026-08-09):** `apps/web/src/pages/orders/blindForms/` — shared
  controls in `fields.tsx`, one hand-written file per type, `DefaultForm` as the permanent
  fallback, and `BlindEditForm` reduced to a dispatcher. This is a SECOND registry (React
  cannot live in `lib/blindTypes`, which runs on the Worker), but `getBlindForm` resolves the
  name through `getBlindType` first and keys on the canonical label, so the two cannot
  disagree about aliases. Draft models and pure functions live apart in `lineItemDrafts.ts`;
  keeping them out of the `.tsx` is what allows Fast Refresh.
- **Materials ↔ blind types (many-to-many):** `material_blind_types` join. The Materials
  settings API embeds `blind_type_ids` on reads and replaces them on create/update. The
  settings UI is a TWO-LEVEL flow: `Materials.tsx` lists blind types (and manages them),
  `MaterialsForType.tsx` (`/settings/materials/:blindTypeId`) lists+adds Materials scoped to
  one type. RULE (updated 2026-07-12): the editor's `materialsForType()` shows ONLY Materials
  linked to the selected type (linked-only; empty until a type is chosen) — the earlier
  "empty links = all types" rule was dropped, and migration 22 linked any orphaned Materials
  to Roller. Materials use dedicated settings routes/pages, not the generic CatalogEditor,
  because of these links. There is no separate "Blind Types" settings page — it lives inside
  Materials.

## Email ingestion (Titan inbox, 2026-10-21)
- Cron `* * * * *` → `lib/inbox/schedule.ts` (`isInboxSyncDue`: every minute 08:00–22:00 Toronto,
  every 10th minute otherwise) → `lib/inbox/run.ts` (`runInboxSync`) → `syncInbox` in `lib/inbox/sync.ts`,
  which takes an injected `MailSource` (IMAP) and `InboxStore` (Supabase) so the whole pipeline
  is tested in memory. `cloudflare:sockets` is imported ONLY by `lib/inbox/titanConnect.ts`.
- Workers FREE plan: 10 ms CPU per cron run. Hence 256 KB per message, 512 KB / 5 messages per
  folder per run, and a cursor save after every message.
- Per-folder UID cursors in `email_sync_state` (UIDVALIDITY + last UID). First run / folder
  rename / UIDVALIDITY change → jump to the newest UID, never re-import. A store failure holds
  the cursor just before that message; `email_messages.message_id` UNIQUE absorbs re-fetches.
- Pure rule modules: `quoteTrim.ts`, `threading.ts`, `rules.ts`; summaries and merges in SQL
  (`refresh_email_thread`, `merge_email_threads`).
- The scheduled handler checks the inbox cron FIRST: its last branch runs auto-expiry for any
  cron it doesn't recognise.

## Estimates, orders and the customer link (2026-10-22)
- An estimate and an order are the SAME `orders` row; "order" means a confirmed stage
  (awaiting_payment → installed). The Estimates page (`/estimates`) shows every row grouped by
  customer; the Orders page (`/orders`, the home screen, `/` redirects to it) shows confirmed rows only.
- The `PageHeader` chevron follows browser history (`lib/backNavigation.ts`); `backTo` is only the fallback for a
  page opened directly.
- Grouping happens server-side (`lib/orderGroups.ts`, `GET /api/orders/grouped`): customers
  ordered by their newest row's `created_at`. `applyListFilters` in `orders.ts` is shared by
  the flat and grouped lists so both match the same rows.
- Staff order URLs resolve by ORDER NUMBER; the customer slug is cosmetic and redirected to
  canonical (`pages/orders/orderRoute.tsx`). Pages read their id via `useOrderRouteId`, never
  `useParams` directly. Build links with `lib/orderPath.ts`; id-only callers use `/orders/:id`.
- **Estimate sends are per customer over a selected set; the order routes no longer email
  estimates.** One action: `POST /api/customers/:id/send-estimates`, orchestrated in
  `lib/estimateSend.ts`, emails ONE customer-link message covering the ticked estimates, with
  no PDF attached and no money in the body. The picker's list is
  `GET /api/customers/:id/sendable-estimates` (`draft`/`sent`, unexpired, has items). There is
  no per-order send route. The count in the email is what the link will SHOW after the send
  (`countActiveEstimates` + newly sent), not the number ticked. Email first, persist after: a
  failed email is a 502 with no write; a mid-way write failure is a 200
  `{ sent, announced, failed }` because the customer already holds the email. An already-`sent`
  row is re-announced only (no write, original `sent_at`); there is no un-share.
- **A send writes status before freezing prices, so a half-written row errs toward locked.**
  `holdsPriceLock('draft')` is false: a row left `draft` with frozen items would be silently
  re-priced by the next `PUT /api/orders/:id`, unfreezing figures the customer already holds.
  A row left `sent` with unfrozen items is the safe half-write (`sent` holds the lock, a retry
  completes the freeze). Per-row writes are sequential so a failure leaves a known prefix.
- The customer link (`/c/:token`, `routes/publicCustomer.ts`) only LISTS; it hands out each
  visible order's own token, and the existing `/public/estimate/:token` routes stay the only
  place a customer acts on an order. Visibility rules live in `lib/customerPortal.ts`.

## Estimate revisions (2026-10-26)
- **Quote snapshot on send.** A send cuts `order_revisions` row Rev N (`rev_no` unique per
  order): `snapshot` = customer view (`PublicQuote`, sanitized: no `uid`, `attributes`,
  `base_unit_price`, hidden items), `source` = staff-only restore copy (order `title` /
  discount + raw `line_items` rows). `source` never leaves `/api/*`. RLS on, no policies.
- **Cut on a send, only if customer-visible content changed.** Saves never cut one; an unchanged
  re-announce writes none. `lib/orderRevisions.ts` `stampSent` wraps `stampQuotedFigures`
  (`'overwrite' | 'fill'`); every send/stage stamp calls it, so after a send
  `orders.quoted_total === latestRevision.total`. Email-then-persist: no revision if the email
  throws. History readers are error-aware (unreadable != empty).
- **Diff drives the banner and the email.** `lib/publicQuote.ts` builds the customer-visible
  quote; `lib/quoteDiff.ts` diffs two of them (hidden items count as removed/added; named
  fields incl. Room and Was price; any other difference of the canonical public quote, line
  order included, is one "Other details updated", so a different snapshot is never "no
  changes"); `lib/estimateEmailChanges.ts` + `email.ts` render the grouped lines of
  `lib/changeSummary.ts` (at most 7, counted by item position, never by label) and an
  "updated" heading/subject when every named estimate is an update (sent rows, and drafts that
  already have revision history). Web `revisionBanner.ts` / `RevisionBannerCard.tsx` is the
  staff banner: "N changes not sent to the customer" (+ Send update) on `sent`/`expired`;
  "Customer confirmed Rev N — current estimate differs" from `awaiting_payment` on (never
  "not sent"/legacy there; hidden when a confirmed order has no revision).
- **Rendered-label changes show up as unsent changes.** The diff compares formatted,
  server-rendered values, so a code change to `describeAttributes` / `optionLineAmounts`
  labels changes every rendered snapshot comparison — expect "changes not sent" on sent orders
  after such a deploy (the stored snapshot keeps the old wording until the next send).
- **Customer page source.** `lib/publicRevision.ts`: latest snapshot while `sent`/`expired`;
  live with no revision (legacy) and from `awaiting_payment` on (version chip withheld once
  that live quote differs from the latest revision); status, payments, edit requests and
  address always live; unreadable history = 500. The customer only ever gets the latest
  version (`revision` = `rev_no` + `sent_at`): no revision list, no change lines, no
  earlier-revision route on `/public/*` (history is staff-only). Public responses pick quote
  fields explicitly (`toPublicQuoteFields`), never spread a stored snapshot. Public confirm
  takes optional `{ rev_no }` (stale = 409, nothing written), stores
  `orders.accepted_revision_id`; a differing saved order is logged, not blocked, and the
  confirm reply + staff email use the accepted revision's total with a review note.
- **Restore is a normal save.** `PUT /api/orders/:id` + `restore_from_revision` (`lib/orderRestore.ts`)
  overlays that revision's `source` price locks (`buildLockMap`) on the current ones, so
  untouched items keep Rev N prices; edited items re-price at today's catalog. `customer_id`,
  `order_date`, `expiry_date`, terms are not restored. 409 from `awaiting_payment` on.
- **Migration-48 notices are unchanged and reset together with revisions.** The notice is the
  live, per-item, dismissible price signal; the banner is the saved, order-level "customer not
  told" signal and is not hidden by a dismissal. Reverting to `draft` clears stamps but keeps
  revisions; the banner is hidden on drafts (`holdsPriceLock` gate).

## Incomplete draft items (2026-11-02)
- **LOCKED: incomplete items only exist on drafts.** Gates (the multi-estimate send, `/mark-sent`, `/confirm`,
  `/status` to sent-or-later, `GET /pdf`) run ONLY while the order's CURRENT status is `draft`, before any side
  effect — token, email, freeze, `stampSent` (quoted stamp + `order_revisions` row), status write. A sent or
  confirmed order is never re-judged against today's Settings scoping, and the editor's chip / total note show
  on drafts only for the same reason. A new route that moves an order out of draft MUST call the gate first.
- **Multi-estimate send gate.** `readSendCandidates` (`lib/estimateSend.ts`) judges every selected draft in one
  scoping load (`incompleteDraftMessages`) and `planSelection` refuses the whole selection on the first
  incomplete draft, naming estimate and item, in the same style as its other refusals. The picker reads
  `incomplete_items` from `GET /api/customers/:id/sendable-estimates` and cannot tick such a draft (`isSendable`).
- **Completeness vs. sent-estimate immunity.** A grandfathered row (`prior` in `resolveLineItems`) and an
  already-quoted draft (`isAlreadyQuoted`, web `draftScope`) are judged with NO hardware slot required — the
  "used slot left empty" half of the old slot gate lives in the completeness rule now, so it must honour the
  same exemption. Measurements, material and required attributes are still judged.
- `lib/lineItemCompleteness.ts` (api and web twins, byte-identical code and tests) is the single rule for what
  is missing; messages are `Item N (Room): choose a <thing>.` Do not re-implement the check in a component or a
  route. A type's required attributes come from `BaseBlindType.requiredAttributes`.
- An incomplete blind is stored at `line_total 0` (add-ons and override kept) via
  `resolveLineItems(..., allowIncomplete)`; it never previews a price (`blindDraftInputs` returns null) and is
  excluded from Material usage. Every `line_items` insert row still carries the same column set.
- Reads annotate (`incomplete_items`, per-line `missing_fields`); list counts chunk ids by 100 and page 1000 rows.
- Money surfaces never show a partial total for an open draft: lists show `IncompleteBadge`, Present shows
  "Total available once every item is complete."

## Website lead intake (2026-11-04)
- `/intake/*` is a third public surface beside `/public/*` (token-gated, maintenance-gated) and `/webhooks/*`
  (bearer secret): unauthenticated, rate-limited, any-origin CORS, and deliberately NOT behind the maintenance
  gate, so a new customer's request is never turned away.
- Persist-then-alert (the reverse of the estimate's email-then-persist): customer → lead row → alert → email.
  Bots get the same 201 as people. The response never reveals whether an email matched a customer.
- A lead is linked to a customer at birth. On an email match only BLANK customer fields are filled; the lead
  row keeps exactly what the visitor typed.
- Propose visit from a lead is email-then-persist (like every customer-facing announcement): email → estimate
  appointment in `proposed` status (the visitor never chose the time, so unlike a Calendar booking it is not
  confirmed at once) → lead `handled` + `appointment_id`. Re-proposing re-times the same visit and keeps its token.
- Lead statuses are the Inbox's `new` / `handled`. List rows' quick actions use `components/RowIconButton.tsx`
  (fixed 36 px icons in a `shrink-0` group BESIDE the row's main button, never inside it).

## Critical Implementation Paths
1. **Order creation:** Customer select → Add line items → Live pricing → Save → Server recalculates
2. **Send flow:** (estimate page: incomplete-draft pre-check, then Send saves first) → Send estimates dialog (the customer's valid estimates, all ticked; an incomplete draft listed but not tickable) → Worker refuses the whole send if a selected draft is incomplete → ONE customer-link email via Resend, no PDF → per selected draft: status=sent, then freeze prices, then `stampSent`
3. **Customer confirm:** Email link → Public view → Confirm → status=awaiting_payment → Notification email
4. **Reverse confirm (user only):** Order detail → Reverse Confirmation → status back to sent
5. **Payment:** Order detail → Record Payment → ledger row → status=in_progress → balance updates → PDF now an Invoice
6. **Ready:** Order detail → Mark Ready → status=ready
7. **Installation scheduling:** Order detail → Propose Installation (date + time) → email to customer → customer confirms/requests on public page → shows on the order; the panel also offers Change time (re-propose) / Delete time (`/install/cancel`)
8. **Installed:** Order detail → Mark Installed → status=installed (terminal)
9. **Revert / delete:** the order-detail Progress timeline shows all stages with an undo icon on earlier ones (`/:id/revert { to }`, backward-only, resets stage metadata; payments stay down to `awaiting_payment` and come off below it, only when the request names them); a Delete Order button removes the order (`DELETE /:id` → `lib/orderDelete.ts`: cascades line
   items, logs, payments, change requests and the installation appointment, releases any applied
   e-Transfer back to the pending inbox, and keeps the customer + their estimate visits)

## Semantic colour (added 2026-07-31)
Hue encodes STATE, never decoration. blue=info/sent, violet=scheduled/in progress,
amber=payment owed, emerald=ready/paid, rose=expired/destructive, slate=draft.

- The `OrderStatus` mapping lives in ONE place: `apps/web/src/lib/statusStyles.ts`
  (`statusLabel`, `statusPill`, `PillTone`). It is JSX-free so it is unit-testable under the
  project's pure-logic Vitest setup.
- Components MUST NOT hard-code a status colour. `StatusBadge` is a thin binding of that
  mapping to the `Pill` primitive and holds no colour knowledge itself.
- Two states that legitimately share a hue are told apart by FILL, not by a new hue —
  `installed` is solid emerald, `ready` is tinted emerald.
- The same discipline extends beyond order status: installations are violet everywhere
  (EventChip, the appointments list, the schedule headings, the order page's Installation
  card), estimate visits emerald.

## UI primitive layer (added 2026-07-31)
`apps/web/src/components/ui/` owns the app's chrome: `Pill`, `Card` (+`CardHeader`,
`CardBody`, `CardFooter`, `CardAccent`), `Button`, `Field` (+`inputClass`), `Modal`,
`StatTile`, re-exported from `ui/index.ts`.

- Pages COMPOSE these rather than repeating class strings, so a future visual change is a
  primitive-level edit instead of a sweep through ~30 files.
- `inputClass` exists as a bare string alongside the `Field` wrapper specifically so pages
  with their own form grids can adopt the treatment WITHOUT being restructured. Existing
  local `INPUT_CLS` constants compose it rather than redefining it.
- `Modal` owns Escape, backdrop dismissal, scroll lock and focus. A caller migrating onto it
  MUST delete its own equivalents or the close handler fires twice.
- NO `window.confirm` / `alert` / `prompt` in the app. Yes/no questions go through
  `useConfirm()` (`ui/confirmContext.ts`): `if (!(await askConfirm({ title, message,
  confirmLabel, tone }))) return;`. `ConfirmProvider` (mounted once in `App.tsx`) renders it
  on `Modal` inside a z-60 layer — above z-40 sheets and z-50 Modals it is raised from — and
  swallows Escape in the window capture phase so only the confirm closes. `tone: 'danger'`
  for deletes, discards and reversals; default `primary` for forward moves.
- Cards carry a shadow AND a hairline border. The border is not redundant — the app is used
  on phones outdoors where a soft shadow alone can vanish in daylight.

## Design tokens are the propagation lever (added 2026-07-31)
`apps/web/src/index.css`'s `@theme` block is the single point of visual control.

- **Never delete a token name; change its value.** The pre-2026-07-31 system flattened every
  radius token to 2px, so the codebase says `rounded-sm` almost everywhere. Retokenizing
  reshaped the entire app with zero markup edits — and by the same mechanism, removing a
  name silently breaks every page nobody happened to open.
- Corollary: `rounded-full` used to render as a SQUARE. Any pre-2026-07-31 markup that says
  `rounded-full` may have meant "not a circle". Audit before trusting it.
- ~~`Sidebar`'s width and `Layout`'s `lg:pl-[…]` are one measurement written in two files.~~
  **Retired 2026-08-03.** That pairing is gone. Rail width is now `--sidebar-w` alone:
  `.app-shell-rail { width }` and `.app-shell-main { padding-inline-start }` both read it,
  and `Layout` picks the value by stamping `data-rail="icons|expanded"` on `.app-shell`.
  There is no second copy to keep in sync. Do not reintroduce a literal rail width.

## Font sizes scale from one variable (2026-11-04)
- Every font size multiplies by `--font-scale`, which the per-device Text size setting sets on `<html>`
  (`data-font-size`, `lib/fontSize.ts`). Use `text-xs` … `text-3xl` or the px tokens `text-10px` … `text-22px`.
  **Never write `text-[Npx]`**: an arbitrary value is a fixed `font-size` the setting cannot reach. Need a new
  size? Add `--text-Npx: calc(Npx * var(--font-scale))` to `@theme` in `index.css`. Inline `fontSize` styles
  likewise use `var(--text-…)`.

## App shell & responsive layout (2026-08-03)
- **One nav component for every width.** `Sidebar` renders a collapsible rail at `md+` and a
  full-screen overlay below it. `BottomNav` and `Layout`'s `nav` prop were DELETED — the
  split of "sidebar at lg+, tab bar below, tab bar suppressed on detail pages" left tablets
  and every detail page with no navigation at all. Do not reintroduce a second nav component
  keyed on width.
- **One horizontal track.** `.page-container` (in `index.css`, re-exported as
  `PAGE_CONTAINER` from `PageHeader`) is the only page container: fluid, gutters 16/24/32px,
  capped at `var(--page-max, 1600px)`. Page headers and page bodies MUST use it, or they sit
  on different tracks and stop aligning. Narrow a body with `[--page-max:48rem]` on the same
  element — never with a second `max-w-*` utility, which resolves against `.page-container`'s
  own `max-width` by Tailwind's internal sort order rather than by written order.
- **Breakpoint meanings on the order screen:** `md` (768) = rail appears; `xl` (1280) = the
  summary rail appears as a third column and the sticky bottom action bar goes away. The
  order screen's `lg:` classes were remapped to `xl:` for this reason — `lg` no longer marks
  anything structural there.
- **Measured, not assumed, sticky offsets.** `--action-bar-h` and `--order-head-h` are both
  published from a `ResizeObserver` in `OrderDetail`. Hard-coded pixel offsets for these are
  wrong at most lifecycle stages and most widths; that is how `top-[57px]` came to be wrong.
- **Touch/overflow invariant:** assert `document.documentElement.scrollWidth ===
  window.innerWidth`. The page root's `overflow-x-clip` guard HIDES horizontal overflow, so
  "it looks fine" is not evidence.

## Every email has a switch

`sendEmail` (`apps/api/src/lib/email.ts`) will not compile without a `kind` from `lib/emailSwitches.ts` and the rows its
switch is read from. To add an email: add the kind to BOTH `emailSwitches.ts` files and both pinned test lists, add a
trigger to `routes/emailSwitches.routes.test.ts`, and handle the `'off'` answer. Never stamp or log a send that came back
`'off'`. A select that feeds `switches` must include `email_switches`.
