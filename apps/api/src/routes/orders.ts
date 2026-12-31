// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Orders route group — mounted at `/api/orders` behind `requireAuth`.
 *
 * An ORDER is the first-class record (customer, line items, totals,
 * lifecycle). An "estimate" is just the PDF/email artifact we send
 * about an order; an "invoice" is the same document once a payment has
 * been recorded.
 *
 * Lifecycle: draft → sent → awaiting_payment → in_progress → completed
 * (plus `expired` for sent estimates whose validity date lapses).
 *
 * Endpoints:
 *   GET    /              list with `?status=` and `?q=` filters
 *   POST   /              create — server generates the order number
 *                         (retrying on the UNIQUE index) and computes
 *                         ALL pricing from catalog prices it fetches
 *   GET    /:id           order + ordered line items + customer +
 *                         payments, with a defensive expiry check
 *   PUT    /:id           replace fields + line items, full recalc;
 *                         editable at ANY lifecycle stage
 *   GET    /:id/logs      activity trail (newest first)
 *   GET    /:id/edit-requests
 *                         customer change requests (newest first)
 *   POST   /:id/edit-requests/:requestId/resolve
 *                         mark one change request handled
 *   GET    /:id/pdf       stream the Estimate (or Invoice once paid) PDF
 *   POST   /:id/mark-sent mark as sent WITHOUT emailing (draft → sent)
 *   POST   /:id/public-token
 *                         return the customer-facing capability token,
 *                         minting one if absent — backs the staff
 *                         "Customer View" preview on unsent drafts
 *   POST   /:id/confirm   user confirm (draft/sent → awaiting_payment)
 *   POST   /:id/unconfirm reverse a confirmation (awaiting_payment → sent)
 *   POST   /:id/payments  record a payment (awaiting_payment → in_progress
 *                         on the first one); balance derived from ledger
 *   POST   /:id/payments/:paymentId/receipt
 *                         email a branded receipt for one payment with
 *                         server-computed paid-to-date and balance;
 *                         stamps payments.receipt_sent_at on success
 *   POST   /:id/cancel-request/resolve
 *                         answer a customer's cancellation request:
 *                         accept (reverses the confirmation, no email)
 *                         or deny (keeps it, emails the customer)
 *   POST   /:id/ready     goods ready to install (in_progress → ready)
 *   POST   /:id/installed terminal state (ready → installed)
 *   POST   /:id/revert    move an order back to an earlier stage
 *
 *   DELETE /:id           delete an order and everything attached to
 *                         it (line items, logs, payments, change
 *                         requests, the installation visit); the
 *                         customer and the e-Transfer inbox stay
 *
 * Scheduling (estimate visits + installations) lives in the standalone
 * `appointments` table and is served by routes/appointments.ts — this
 * module no longer carries any calendar or visit-proposal endpoints.
 *
 * AUTHORITATIVE PRICING: clients send measurements and option IDs only.
 * The Worker fetches material/cassette/bottom-rail/control prices from
 * the catalog, snapshots names + prices onto each line item, and
 * computes unit prices, line totals, and order totals with lib/pricing
 * + lib/totals. Client-computed money values are never trusted or
 * persisted.
 */

import { Hono } from 'hono';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseAdmin } from '../lib/supabase';
import { ORDER_TITLE_MAX, normalizeOrderTitle, titlePatch } from '../lib/orderTitle';
import { groupOrdersByCustomer } from '../lib/orderGroups';
import { calculateBlindUnitPriceForType } from '../lib/pricing';
import { getBlindType } from '../lib/blindTypes';
import { carryDisplayOnlyAttributes } from '../lib/lockedAttributes';
import type {
  BlindAttributes,
  CatalogResolver,
  CatalogSlot,
  HardwareCharge,
  PriceBasis,
} from '../lib/blindTypes/base';
import { isPriceBasis } from '../lib/blindTypes/base';
import { loadSlotScoping } from '../lib/optionScoping';
import { incompleteMessage, missingFields, type CompletenessInput } from '../lib/lineItemCompleteness';
import {
  annotateOrderCompleteness,
  attachIncompleteCounts,
  incompleteMessageFor,
  loadIncompleteMessage,
} from '../lib/orderCompleteness';
import { calculateTotals } from '../lib/totals';
import { applyPriceAdjustments, type Addon } from '../lib/lineItemAdjustments';
import { lockApplies, pricingFingerprint, type PriceLockInput } from '../lib/priceLock';
import {
  buildLockMap,
  buildQuotedMap,
  clearOrderPriceLocks,
  freezeOrderPrices,
  type QuotedColumns,
  type StoredLock,
} from '../lib/priceLockStore';
import { revisionDetailFields, stampSent } from '../lib/orderRevisions';
import {
  loadRevisionSource,
  overlayRevisionLocks,
  planRestore,
  restoreLogLine,
} from '../lib/orderRestore';
import { describePriceChanges } from '../lib/lineItemAuditLog';
import { CONFIRMATION_CLEARED, takePaymentsOff } from '../lib/confirmationReversal';
import { recordPaymentWithClaim } from '../lib/etransferClaim';
import { generateOrderNumber, nextOrderSequence, orderNumberPattern, parseDateOnly } from '../lib/orderNumber';
import { buildDocumentPdf, fetchLogo, toBase64, type PdfDocumentData } from '../lib/pdf';
import { greetingName } from '../lib/customerName';
import { formatDateLong, torontoDateISO } from '../lib/timeText';
import { issueWarrantyIfPaid } from '../lib/warrantyIssue';
import { emailOffMessage, isEmailOn } from '../lib/emailSwitches';
import { withdrawWarrantyIfOwing } from '../lib/warrantyWithdraw';
import { toDuplicateInput } from '../lib/orderDuplicate';
import { deleteOrderCascade } from '../lib/orderDelete';
import { deletePaymentReleasingEtransfer } from '../lib/paymentDelete';
import { buildWarrantyCoverage } from '../lib/warranty';
import { buildWarrantyPdf } from '../lib/warrantyPdf';
import { logOrderEvent } from '../lib/orderLog';
import { ensureTermsSnapshot } from '../lib/termsSnapshot';
import { moveVisitToCustomer } from '../lib/visitReassign';
import { PUBLIC_TOKEN_RE, buildPublicEstimatePayload, loadOrderByPublicToken } from '../lib/publicEstimate';
import {
  sendEmail,
  brandFromSettings,
  buildInvoiceEmailHtml,
  buildReceiptEmailHtml,
  buildCancellationDeniedHtml,
} from '../lib/email';
import { customerMatchClause, searchTokens } from '../lib/searchTerms';
import type { AuthVariables } from '../middleware/auth';
import type { Env } from '../index';

const app = new Hono<{ Bindings: Env; Variables: AuthVariables }>();

/* ------------------------------------------------------------------ */
/* Validation schemas                                                  */
/* ------------------------------------------------------------------ */

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

/**
 * One consultant-added extra on a line item.
 *
 * `addons[].price` and `unit_price_override` below are, alongside a
 * custom item's own `unit_price`, the ONLY money a client may dictate —
 * a deliberate, named widening of AI_GUIDELINES rule 1 rather than a
 * loosened schema. The bounds here are the whole guard, and every value
 * that gets through is written to the order activity log on save.
 *
 * `.strict()` is what stops a future `taxable` or `cost` field from
 * riding along inside an add-on unnoticed.
 */
const addonSchema = z
  .object({
    label: z.string().min(1, 'Add-on needs a label').max(200),
    price: z.number().min(0).max(1_000_000),
  })
  .strict();

/** Adjustment fields shared by every line-item shape. */
const adjustmentFields = {
  addons: z.array(addonSchema).max(10, 'At most 10 add-ons per item').default([]),
  show_original_price: z.boolean().default(true),
};

/**
 * The identity and visibility fields every line-item shape carries.
 *
 * `uid` is optional on the wire: an item the client has never saved has
 * none, and the Worker mints one. An item that HAS been saved sends back
 * the uid it was given, which is the only way `PUT /:id` can tell —
 * across the wholesale delete/insert every save performs — whether a
 * given item's visibility changed. Position cannot answer that: it moves
 * whenever an item is added, removed or reordered.
 *
 * `hidden` keeps an item in the editor while removing it from the order
 * total and from every customer- and production-facing document. It
 * defaults to false, so any caller that omits it leaves every item
 * visible.
 */
const identityFields = {
  uid: z.string().uuid().optional(),
  hidden: z.boolean().default(false),
};

/**
 * Consultant-typed unit price replacing the calculated one. Absent from
 * `customItemBase` on purpose — a custom item's price is already freely
 * typed, so a second price field would be two names for one number.
 */
const overrideField = z.number().min(0).max(1_000_000).nullable().default(null);

/**
 * Blind line item: measurements + catalog option ids — deliberately
 * `.strict()` so any client-supplied money field (unit_price etc.) is
 * REJECTED with 400 rather than silently stripped; pricing is
 * exclusively server-side apart from the declared adjustment fields.
 */
const blindItemSchema = z
  .object({
    item_type: z.literal('blind'),
    room_name: z.string().max(200).default(''),
    blinds_type: z.string().max(100).default(''),
    /**
     * A BLANK measurement or material is allowed (spec 2026-11-02): a
     * draft may hold a blind that is not decided yet. A blank panel is
     * `null` so the panel COUNT survives; a typed value must still be
     * positive. Whether blanks are acceptable for THIS order is decided
     * in `resolveLineItems` (`allowIncomplete`), never here.
     */
    panels: z.array(z.number().positive().max(1000).nullable()).max(10).default([]),
    height_cm: z.number().positive().max(1000).nullable().default(null),
    material_id: z.string().uuid().nullable().default(null),
    /**
     * All four nullable because a blind type may not use a slot at all —
     * Curtains has neither a cassette nor a bottom rail. WHICH slots a
     * type uses is DATA (the `<catalog>_blind_types` join tables,
     * migration 35) and is enforced in `resolveLineItems` via
     * `loadSlotScoping`, not here: Zod cannot branch on the sibling
     * `blinds_type` field. Sending an id for a slot the type does not use
     * is rejected there, so the form and the price cannot disagree.
     *
     * `control_id` joined the nullable set with migration 35: a type with
     * no control option scoped to it prices its control at 0 and stores
     * null, exactly as the cassette already did.
     */
    cassette_id: z.string().uuid().nullable().default(null),
    bottom_rail_id: z.string().uuid().nullable().default(null),
    control_id: z.string().uuid().nullable().default(null),
    installation_id: z.string().uuid().nullable().default(null),
    color: z.string().max(100).default(''),
    note: z.string().max(1000).default(''),
    /**
     * The blind type's own extra inputs. Accepted loosely here and
     * re-parsed in `resolveLineItems` through that type's own
     * `attributeSchema`, because the discriminator this shape needs
     * (`blinds_type`) is a sibling field — Zod cannot branch on it in
     * the same object. That second parse is `.strict()`, so an
     * undeclared key is still a 400.
     */
    attributes: z.record(z.unknown()).default({}),
    quantity: z.number().int().min(1).max(999),
    unit_price_override: overrideField,
    ...adjustmentFields,
    ...identityFields,
  })
  .strict();

/**
 * Preset line item: a catalog reference the Worker prices itself.
 *
 * `unit_price` survives ONLY for rows created before `preset_id` existed
 * — an order saved back with a legacy preset item still has to
 * round-trip. When `preset_id` is present the sent `unit_price` is
 * ignored entirely and the catalog price wins, which is what makes
 * "reset to calculated" mean something on a preset.
 *
 * Left UN-refined: `z.discriminatedUnion` requires each member to be a
 * plain object schema, and `.refine()` would return a `ZodEffects` it
 * refuses. The cross-field rules live on the union's `superRefine`.
 */
const presetItemBase = z
  .object({
    item_type: z.literal('preset'),
    preset_id: z.string().uuid().nullable().default(null),
    title: z.string().max(200).default(''),
    description: z.string().max(2000).default(''),
    quantity: z.number().int().min(1).max(999),
    unit_price: z.number().min(0).max(1_000_000).optional(),
    unit_price_override: overrideField,
    ...adjustmentFields,
    ...identityFields,
  })
  .strict();

/** Custom line item: free-form title, multi-line description, typed price. */
const customItemBase = z
  .object({
    item_type: z.literal('custom'),
    title: z.string().max(200).default(''),
    description: z.string().max(2000).default(''),
    quantity: z.number().int().min(1).max(999),
    unit_price: z.number().min(0).max(1_000_000),
    ...adjustmentFields,
    ...identityFields,
  })
  .strict();

/**
 * The three item shapes, plus the rules that span two fields at once and
 * therefore cannot live on either field alone.
 */
const lineItemSchema = z
  .discriminatedUnion('item_type', [blindItemSchema, presetItemBase, customItemBase])
  .superRefine((it, ctx) => {
    if (it.item_type === 'blind') return;
    // A flat item with no text at all would print as a nameless row on
    // every document. Either field alone is enough.
    if (it.title.trim() === '' && it.description.trim() === '') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Give the item a title or a description',
      });
    }
    // A preset is priced from the catalog OR carries a legacy typed
    // price. With neither there is nothing to charge.
    if (it.item_type === 'preset' && it.preset_id === null && it.unit_price === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Preset item needs a preset or a price',
      });
    }
  });

/** Payload for POST / and PUT /:id. */
const orderSchema = z
  .object({
    customer_id: z.string().uuid(),
    /** Optional estimate label (migration 47); blank → null, absent → untouched. */
    title: z
      .string()
      .max(ORDER_TITLE_MAX * 4)
      .nullable()
      .optional()
      .refine((v) => (normalizeOrderTitle(v) ?? '').length <= ORDER_TITLE_MAX, {
        message: `Title must be ${ORDER_TITLE_MAX} characters or fewer`,
      }),
    order_date: isoDate.optional(),
    expiry_date: isoDate.optional(),
    discount_type: z.enum(['fixed', 'percent']).default('fixed'),
    discount_value: z.number().min(0).max(1_000_000).default(0),
    line_items: z.array(lineItemSchema).max(200).default([]),
    /** PUT only: this save restores that revision (see `lib/orderRestore.ts`). */
    restore_from_revision: z.string().uuid().optional(),
    /**
     * PUT only: the `content_version` the editor loaded (migration 55).
     * When present, the save is refused with 409 if the stored version
     * has moved. Optional so a browser still running an older web bundle
     * keeps saving as before. Capped at the Postgres `integer` maximum so
     * an out-of-range figure is a 400, not a database error.
     */
    expected_version: z.number().int().min(0).max(2_147_483_647).optional(),
  })
  .strict();

/** Payload for POST /: a new order has no revision and no version, so either is a 400 (still strict). */
const createOrderSchema = orderSchema.omit({ restore_from_revision: true, expected_version: true });

/** Payload for POST /:id/payments — a single ledger entry. */
const paymentSchema = z
  .object({
    amount: z.number().positive().max(10_000_000),
    paid_on: isoDate.optional(),
    note: z.string().max(500).default(''),
    /** When set, links & marks this pending e-Transfer as applied. */
    etransfer_id: z.string().uuid().optional(),
    /**
     * Idempotency key minted once per payment intent. A replay (double
     * tap, retried request) with the same key records nothing and answers
     * 200 with the current order; the same key on a different amount,
     * order or e-Transfer is a 409.
     */
    client_key: z.string().uuid().optional(),
    /**
     * Sent only after a 409 `possible_duplicate`, once staff confirm the
     * customer really paid twice: records the payment even though the
     * same money is already on the order through the other door — a
     * hand-entered payment beside an e-Transfer payment, or an applied
     * e-Transfer beside a hand-entered payment (`lib/paymentDuplicate.ts`).
     */
    confirm_duplicate: z.boolean().optional(),
  })
  .strict();

/** Optional consultant note accepted when emailing an estimate/invoice/receipt. */
const sendMessageSchema = z
  .object({ message: z.string().max(1000).optional() })
  .strict();

/**
 * Payload for POST /:id/cancel-request/resolve.
 *
 * `accept` mirrors the `/cut-done { done }` shape. `message` is the
 * consultant's optional explanation, included in the denial email and
 * ignored entirely when `accept` is true (an accepted request sends no
 * email — the order simply returns to `sent`).
 */
const resolveCancelSchema = z
  .object({ accept: z.boolean(), message: z.string().max(1000).optional() })
  .strict();

/** Statuses that accept edits and estimate sends. */
const EDITABLE = ['draft', 'sent'] as const;

/** Confirmed statuses — the order is now an Invoice, not an Estimate. */
const CONFIRMED = ['awaiting_payment', 'in_progress', 'ready', 'installed'] as const;
function isConfirmed(status: string): boolean {
  return (CONFIRMED as readonly string[]).includes(status);
}

/**
 * Statuses whose line-item prices are FROZEN (migration 39).
 *
 * Everything from `sent` onward: the moment an estimate reaches the
 * customer the shop has quoted those figures, so a later pricing-formula
 * change or catalog edit must not rewrite them on the next save.
 * Confirmation is not the commitment — it is the customer accepting one
 * already made.
 *
 * `expired` is included because a lapsed estimate is one that WAS sent;
 * its prices go live again only when it is revived to `draft` (see the
 * revive branch in `PUT /:id`), which is the single status here that
 * releases the locks.
 */
const PRICE_LOCKED = ['sent', 'expired', ...CONFIRMED] as const;
function holdsPriceLock(status: string): boolean {
  return (PRICE_LOCKED as readonly string[]).includes(status);
}


/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/**
 * Row shape inserted into line_items (before order_id/position).
 *
 * `line_total`, `hidden` and `uid` are named rather than left to the
 * index signature because the totals sum and the visibility diff read
 * them directly, and neither should have to do so through `unknown`.
 */
type LineItemRow = Record<string, unknown> & {
  line_total: number;
  hidden: boolean;
  uid: string;
};

/**
 * What an order already held before the save that is replacing it,
 * indexed by line-item `uid` — the only identity that survives the
 * wholesale delete/insert.
 *
 * Built in `PUT /:id` for a price-locked order and consumed by
 * {@link resolveLineItems}; see its `prior` parameter for what each half
 * decides.
 */
interface PriorItems {
  /** Every uid the order carried, whether or not it was locked. */
  uids: Set<string>;
  /**
   * The quoted stamp and any notice acknowledgement, by uid, for the
   * items a send has stamped — carried across the save untouched.
   */
  quoted: Map<string, QuotedColumns>;
}

/**
 * The blind-only columns a preset/custom row must still carry.
 *
 * Named once because every flat row — freshly priced or price-locked —
 * has to present the SAME column set: PostgREST unifies keys across a
 * bulk insert and NULL-fills the gaps, which violates the not-null
 * defaults on `description`, `panels` and `attributes`.
 */
const FLAT_ITEM_NULLS = {
  room_name: '',
  blinds_type: '',
  panels: [] as number[],
  height_cm: null,
  material_id: null,
  material_name: null,
  material_price_per_sqm: null,
  cassette_id: null,
  cassette_name: null,
  cassette_price_per_m: null,
  cassette_price_basis: null,
  bottom_rail_id: null,
  bottom_rail_name: null,
  bottom_rail_price_per_m: null,
  bottom_rail_price_basis: null,
  control_id: null,
  control_name: null,
  control_price_per_item: null,
  control_price_basis: null,
  installation_id: null,
  installation_name: null,
  installation_price_per_item: null,
  installation_price_basis: null,
  note: '',
  color: '',
  // Flat items carry no per-type inputs, but the key MUST be present:
  // `attributes` is not-null and PostgREST would NULL-fill it.
  attributes: {},
} as const;

/**
 * Re-derives the pricing inputs of one INCOMING item, so the payload can
 * be fingerprinted against the lock stored for it (`lib/priceLock.ts`).
 *
 * The mirror of `lockInputFromRow`, which does the same for a stored
 * row; the two must describe the same item identically or a confirmed
 * order would re-price itself on its first save.
 */
function lockInputFromPayload(it: z.infer<typeof lineItemSchema>): PriceLockInput {
  if (it.item_type === 'blind') {
    return {
      item_type: 'blind',
      blinds_type: it.blinds_type,
      // An incomplete item never reaches a lock (it exists only on a
      // draft), so these maps are identity for every item that does.
      panels: it.panels.map((p) => p ?? 0),
      height_cm: it.height_cm ?? 0,
      material_id: it.material_id,
      cassette_id: it.cassette_id,
      bottom_rail_id: it.bottom_rail_id,
      control_id: it.control_id,
      installation_id: it.installation_id,
      attributes: it.attributes,
    };
  }
  return {
    item_type: it.item_type,
    preset_id: it.item_type === 'preset' ? it.preset_id : null,
    unit_price: it.unit_price ?? null,
  };
}

/**
 * Resolves validated line-item inputs into insertable rows:
 * fetches catalog prices for blind options, snapshots names + prices,
 * and computes unit_price / line_total server-side.
 *
 * `locks` is passed ONLY for a confirmed order (migration 39). Its
 * presence has two effects:
 *   - an item whose stored lock still matches the inputs it just sent is
 *     written back with its FROZEN price and its original catalog
 *     snapshot, without a single catalog lookup — so neither a formula
 *     change, a catalog price change, nor a deleted option can move or
 *     block it;
 *   - every other item (edited, or added after confirmation) is priced
 *     normally and then locked at that figure.
 * Omit `locks` for a draft/sent estimate and every row comes back
 * live-priced, with both lock columns null.
 *
 * `prior` describes what this order already held before the save, and is
 * passed under the same condition as `locks`. It does two things:
 *   - carries each item's migration-48 `quoted_base_price` across the
 *     wholesale line-item replacement, by `uid`;
 *   - GRANDFATHERS the hardware-slot requirement for an item that was
 *     already on the order and never carried a lock — a row saved before
 *     migration 39. Without this, adding an option to a blind type makes
 *     every estimate already quoted on that type unsavable, and so
 *     unpresentable. An item whose lock is intact never reaches the gate
 *     at all (see the locked branch below), and one whose lock BROKE is
 *     being re-quoted, so it must satisfy today's requirements.
 *
 * `allowIncomplete` is true only when the order is (or, in this save,
 * becomes) a `draft`. Then a blind the completeness rule reports open is
 * stored with null snapshots for what is missing and `line_total: 0`;
 * otherwise the first such item throws the shared message.
 *
 * @throws Error with a user-readable message when an option id is
 *         unknown (e.g. a material was deleted mid-edit).
 */
async function resolveLineItems(
  sb: SupabaseClient,
  items: z.infer<typeof lineItemSchema>[],
  locks?: Map<string, StoredLock>,
  prior?: PriorItems,
  allowIncomplete = false
): Promise<LineItemRow[]> {
  /**
   * The lock still in force for each item, by position — null where the
   * item is priced from scratch. Resolved BEFORE the id collection below
   * so a frozen item contributes no catalog lookups and passes through
   * none of the catalog validation: its price no longer depends on the
   * catalog, and a confirmed invoice must stay savable after an option
   * it names is deleted from Settings.
   */
  const held: (StoredLock | null)[] = items.map((it) => {
    const lock = it.uid ? locks?.get(it.uid) : undefined;
    return lockApplies(lock, lockInputFromPayload(it)) ? lock! : null;
  });
  const ids = {
    materials: new Set<string>(),
    cassette_options: new Set<string>(),
    bottom_rail_options: new Set<string>(),
    control_options: new Set<string>(),
    installation_options: new Set<string>(),
  };
  /**
   * Ids referenced from `attributes` rather than from a column, keyed by
   * table, together with the numeric column that table snapshots. Driven
   * entirely by each blind type's `catalogRefs`, so this loop needs no
   * knowledge of which types have diverged — it is empty for every type
   * that declares none.
   */
  const refIds = new Map<string, { valueColumn: string; ids: Set<string> }>();
  /**
   * Preset items carrying catalog provenance. Collected here so their
   * prices are fetched in the same batch as every other catalog price —
   * a preset is no more client-priced than a material is.
   */
  const presetIds = new Set<string>();
  for (const [index, it] of items.entries()) {
    if (held[index]) continue;
    if (it.item_type === 'preset') {
      if (it.preset_id) presetIds.add(it.preset_id);
      continue;
    }
    if (it.item_type !== 'blind') continue;
    if (it.material_id) ids.materials.add(it.material_id);
    if (it.cassette_id) ids.cassette_options.add(it.cassette_id);
    if (it.bottom_rail_id) ids.bottom_rail_options.add(it.bottom_rail_id);
    if (it.control_id) ids.control_options.add(it.control_id);
    if (it.installation_id) ids.installation_options.add(it.installation_id);
    for (const ref of getBlindType(it.blinds_type).catalogRefs) {
      const raw = (it.attributes as Record<string, unknown>)[ref.attrKey];
      if (typeof raw !== 'string' || raw === '') continue;
      const entry = refIds.get(ref.table) ?? {
        valueColumn: ref.valueColumn,
        ids: new Set<string>(),
      };
      entry.ids.add(raw);
      refIds.set(ref.table, entry);
    }
  }

  /** Fetches id → {name, price} maps for one catalog table. */
  async function lookup(table: string, idSet: Set<string>, priceCol: string) {
    if (idSet.size === 0) return new Map<string, { name: string; price: number }>();
    const { data, error } = await sb
      .from(table)
      .select(`id, name, ${priceCol}`)
      .in('id', [...idSet]);
    if (error) throw new Error(error.message);
    return new Map(
      (data as unknown as Record<string, unknown>[]).map((r) => [
        String(r.id),
        { name: String(r.name), price: Number(r[priceCol]) },
      ])
    );
  }

  /**
   * Fetches id → {name, price, basis} for one HARDWARE catalog.
   *
   * All four share the same two column names since migration 36, which is
   * what lets one helper serve them where there used to be four calls
   * differing only in a price column. The basis comes from the row and is
   * never client-supplied — it decides what the rate MEANS, so a client
   * that could pick it could pick the price.
   */
  async function hardwareLookup(table: string, idSet: Set<string>) {
    const empty = new Map<string, { name: string; price: number; basis: PriceBasis }>();
    if (idSet.size === 0) return empty;
    const { data, error } = await sb
      .from(table)
      .select('id, name, price, price_basis')
      .in('id', [...idSet]);
    if (error) throw new Error(error.message);
    return new Map(
      (data as unknown as Record<string, unknown>[]).map((r) => {
        // Parsed, not cast: a basis this build cannot charge (one added to
        // the check constraint before the Worker learned it) would price as
        // NaN, so the save is refused with the option named instead.
        if (!isPriceBasis(r.price_basis)) {
          throw new Error(`"${String(r.name)}" has a price basis this version cannot charge.`);
        }
        return [
          String(r.id),
          { name: String(r.name), price: Number(r.price), basis: r.price_basis },
        ];
      })
    );
  }

  const [materials, cassettes, bottomRails, controls, installations, presets, scoping] =
    await Promise.all([
      lookup('materials', ids.materials, 'price_per_sqm'),
      hardwareLookup('cassette_options', ids.cassette_options),
      hardwareLookup('bottom_rail_options', ids.bottom_rail_options),
      hardwareLookup('control_options', ids.control_options),
      hardwareLookup('installation_options', ids.installation_options),
      lookup('preset_line_items', presetIds, 'unit_price'),
      // Which hardware slots each blind type uses. Data, not code — see
      // `lib/optionScoping.ts` and migration 35.
      loadSlotScoping(
        sb,
        items.flatMap((it) => (it.item_type === 'blind' ? [it.blinds_type] : []))
      ),
    ]);

  // One query per referenced catalog table. Empty for every blind type
  // that declares no refs, which today is all of them but Curtains.
  const refRows = new Map<string, Map<string, { name: string; price: number }>>();
  await Promise.all(
    [...refIds].map(async ([table, entry]) => {
      refRows.set(table, await lookup(table, entry.ids, entry.valueColumn));
    })
  );

  /** Backs `resolveCatalogRefs` with the rows just fetched. */
  const resolveRef: CatalogResolver = (table, id) => {
    const hit = refRows.get(table)?.get(id);
    return hit ? { name: hit.name, value: hit.price } : undefined;
  };

  // IMPORTANT: every row must carry the SAME column set. PostgREST
  // bulk inserts unify keys across rows and fill gaps with NULL, which
  // violates the not-null defaults (e.g. description on blind rows) —
  // caught by the live E2E run.
  return items.map((it, position) => {
    const lock = held[position];
    /**
     * The lock columns this row is written with: the frozen figure it
     * was priced from when a lock held, a fresh freeze at the calculated
     * base on a confirmed order, and nulls on an estimate.
     */
    const lockColumns = (base: number) =>
      locks
        ? {
            locked_base_price: lock ? lock.base : base,
            locked_inputs_fingerprint: lock
              ? lock.fingerprint
              : pricingFingerprint(lockInputFromPayload(it)),
          }
        : { locked_base_price: null, locked_inputs_fingerprint: null };

    /**
     * The migration-48 stamp this row keeps: what the customer was last
     * SENT for it. Carried across, never recomputed — a save is not a
     * send, and the editor's price-update notice is this figure against
     * the one being written now. Null for an item no send has stamped,
     * which is every item of a draft order and every item added since.
     */
    const quotedColumns: QuotedColumns = (it.uid ? prior?.quoted.get(it.uid) : undefined) ?? {
      quoted_base_price: null,
      quoted_notice_ack_base: null,
    };

    /**
     * True when this item's hardware requirement is NOT enforced: it was
     * already on the order, the order's prices are frozen, and it never
     * carried a lock — a row from before migration 39, quoted under
     * whatever the catalog required then. See `prior` on this function.
     */
    const grandfathered = Boolean(it.uid && prior?.uids.has(it.uid) && !locks?.has(it.uid));

    if (it.item_type !== 'blind') {
      // A preset with provenance is priced by the SERVER from the
      // catalog; any unit_price the client sent is ignored, exactly as a
      // material's price is. Only a legacy preset (saved before
      // preset_id existed) and a custom item fall back to the typed
      // figure.
      //
      // A locked item skips all of that: its price was settled when the
      // order was confirmed, so a preset deleted from the catalog since
      // must not stop the invoice from saving.
      let base: number;
      if (lock) {
        base = lock.base;
      } else if (it.item_type === 'preset' && it.preset_id) {
        const preset = presets.get(it.preset_id);
        if (!preset) throw new Error('Selected preset item no longer exists.');
        base = preset.price;
      } else {
        base = it.unit_price ?? 0;
      }
      // A custom item's price is already typed by the consultant, and a
      // legacy preset has no catalog default to return to — in both cases
      // `base` IS the typed figure, so an override would be a second name
      // for one number.
      const canOverride = it.item_type === 'preset' && it.preset_id !== null;
      const adjusted = applyPriceAdjustments({
        base,
        quantity: it.quantity,
        override: canOverride ? it.unit_price_override : null,
        addons: it.addons as Addon[],
      });
      return {
        item_type: it.item_type,
        position,
        // Minted here when the client has none — an item saved for the
        // first time has no identity yet, and this is where it gets one.
        uid: it.uid ?? crypto.randomUUID(),
        hidden: it.hidden,
        ...FLAT_ITEM_NULLS,
        title: it.title,
        preset_id: it.item_type === 'preset' ? it.preset_id : null,
        description: it.description,
        quantity: it.quantity,
        show_original_price: it.show_original_price,
        unit_price: adjusted.unit_price,
        base_unit_price: adjusted.base_unit_price,
        addons: adjusted.addons,
        line_total: adjusted.line_total,
        ...lockColumns(base),
        ...quotedColumns,
      };
    }
    // A locked blind is written back exactly as it was priced: the frozen
    // base, plus the catalog rates and resolved attributes that explain
    // it. Nothing below runs for it — no lookup, no slot-scoping gate —
    // because its price no longer depends on the catalog, and a confirmed
    // invoice must stay savable after Settings drops an option it names.
    // The editable, non-pricing fields (room, note, colour, visibility,
    // quantity, add-ons, override) still come from the payload.
    if (lock) {
      const adjusted = applyPriceAdjustments({
        base: lock.base,
        quantity: it.quantity,
        override: it.unit_price_override,
        addons: it.addons as Addon[],
      });
      const snap = lock.snapshot;
      // Pricing inputs and snapshots stay frozen; only the type's
      // display-only keys (Dual Shades' back colour) flow from the payload,
      // so a recoloured line prints the colour the consultant just typed.
      // Types without such keys skip the parse and keep today's behaviour.
      const lockedType = getBlindType(it.blinds_type);
      let lockedAttributes = snap.attributes;
      if (lockedType.displayOnlyKeys.length > 0) {
        const parsed = lockedType.attributeSchema.safeParse(it.attributes);
        if (!parsed.success) {
          throw new Error(
            `Item ${position + 1}: ${it.blinds_type || 'this blind type'} does not accept those options.`
          );
        }
        lockedAttributes = carryDisplayOnlyAttributes(
          snap.attributes,
          parsed.data as BlindAttributes,
          lockedType.displayOnlyKeys
        );
      }
      return {
        item_type: 'blind',
        position,
        uid: it.uid ?? crypto.randomUUID(),
        hidden: it.hidden,
        room_name: it.room_name,
        blinds_type: it.blinds_type,
        panels: it.panels,
        height_cm: it.height_cm,
        material_id: it.material_id,
        material_name: snap.material_name,
        material_price_per_sqm: snap.material_price_per_sqm,
        cassette_id: it.cassette_id,
        cassette_name: snap.cassette_name,
        cassette_price_per_m: snap.cassette_price_per_m,
        cassette_price_basis: snap.cassette_price_basis,
        bottom_rail_id: it.bottom_rail_id,
        bottom_rail_name: snap.bottom_rail_name,
        bottom_rail_price_per_m: snap.bottom_rail_price_per_m,
        bottom_rail_price_basis: snap.bottom_rail_price_basis,
        control_id: it.control_id,
        control_name: snap.control_name,
        control_price_per_item: snap.control_price_per_item,
        control_price_basis: snap.control_price_basis,
        installation_id: it.installation_id,
        installation_name: snap.installation_name,
        installation_price_per_item: snap.installation_price_per_item,
        installation_price_basis: snap.installation_price_basis,
        title: '',
        preset_id: null,
        description: '',
        note: it.note,
        color: it.color,
        attributes: lockedAttributes,
        quantity: it.quantity,
        show_original_price: it.show_original_price,
        unit_price: adjusted.unit_price,
        base_unit_price: adjusted.base_unit_price,
        addons: adjusted.addons,
        line_total: adjusted.line_total,
        ...lockColumns(lock.base),
        ...quotedColumns,
      };
    }

    const blindType = getBlindType(it.blinds_type);
    const label = it.blinds_type || 'this blind type';
    // Open fields are judged FIRST: on a non-draft order an incomplete
    // item is refused with the shared message before anything is looked
    // up; on a draft it is priced at $0 below. A GRANDFATHERED row (see
    // `prior`) is judged as an unknown type is — no hardware slot is
    // required of it — so a slot its type gained since the estimate was
    // quoted cannot block the save; the web's `draftMissingFields` exempts
    // the same rows through `isAlreadyQuoted`.
    const missing = missingFields(
      it,
      grandfathered ? { isKnownType: () => false, usesSlot: () => false } : scoping
    );
    if (missing.length > 0 && !allowIncomplete) {
      throw new Error(incompleteMessage(position, it, missing));
    }
    const complete = missing.length === 0;
    const material = it.material_id ? materials.get(it.material_id) : undefined;
    if (it.material_id && !material) throw new Error('Selected material no longer exists.');

    // Resolve the chosen rows FIRST. An id that no longer resolves is
    // reported as the deletion it is; deferring this behind the slot
    // gates below would report a deleted option as "this type does not
    // take one", because deleting the row cascades its scoping links away
    // and the slot goes quiet in the same breath.
    const cassette = it.cassette_id ? cassettes.get(it.cassette_id) : null;
    const bottomRail = it.bottom_rail_id ? bottomRails.get(it.bottom_rail_id) : null;
    const control = it.control_id ? controls.get(it.control_id) : null;
    const installation = it.installation_id ? installations.get(it.installation_id) : null;
    if (it.cassette_id && !cassette) throw new Error('Selected cassette option no longer exists.');
    if (it.bottom_rail_id && !bottomRail) {
      throw new Error('Selected bottom rail option no longer exists.');
    }
    if (it.control_id && !control) throw new Error('Selected control option no longer exists.');
    if (it.installation_id && !installation) {
      throw new Error('Selected installation option no longer exists.');
    }

    // A type either uses a hardware slot or it does not. Storing an id
    // for a slot the type has no formula for would name that option on
    // every document while contributing nothing to the price, so the
    // form and the total would disagree.
    //
    // An UNKNOWN blind type — legacy free text, or one since deleted from
    // Settings — has no scoping rows to consult and is left unconstrained:
    // demanding ids it never carried would make every pre-dropdown order
    // permanently unsavable. A GRANDFATHERED row is unconstrained for the
    // same reason one stage later: adding an option to a blind type must
    // not reach back into estimates already quoted on it.
    const enforced = scoping.isKnownType(it.blinds_type) && !grandfathered;
    const uses = (slot: CatalogSlot) => scoping.usesSlot(it.blinds_type, slot);
    // An id for a slot the type does not use would name an option on
    // every document while pricing nothing. The OTHER half — a used slot
    // left empty — is the completeness rule's now (above).
    if (enforced && it.cassette_id && !uses('cassette')) {
      throw new Error(`Item ${position + 1}: ${label} does not take a cassette.`);
    }
    if (enforced && it.bottom_rail_id && !uses('bottom_rail')) {
      throw new Error(`Item ${position + 1}: ${label} does not take a bottom rail.`);
    }
    if (enforced && it.control_id && !uses('control')) {
      throw new Error(`Item ${position + 1}: ${label} does not take a control option.`);
    }
    if (enforced && it.installation_id && !uses('installation')) {
      throw new Error(`Item ${position + 1}: ${label} does not take an installation option.`);
    }
    // Second, type-aware gate: the loose `z.record` on the payload schema
    // only proved the blob is an object. This parses it through the blind
    // type's own strict schema, so an undeclared key — a price above all
    // — is a 400 rather than a silent write into the jsonb column.
    const parsedAttrs = blindType.attributeSchema.safeParse(it.attributes);
    if (!parsedAttrs.success) {
      throw new Error(`Item ${position + 1}: ${label} does not accept those options.`);
    }
    // Snapshot AFTER the parse, and always overwriting: this is the only
    // way a catalog-backed price (a pleat multiplier, an installation
    // charge) enters the blob, so a client can never supply one.
    const attributes = blindType.resolveCatalogRefs(
      parsedAttrs.data as Record<string, string | number | boolean>,
      resolveRef
    );

    // The charges this blind actually carries, each with the basis its
    // own catalog row declares. A slot with no chosen option is ABSENT
    // rather than zeroed — there is no charge to make, and a 0 entry
    // would claim there was one at no cost.
    const hardware: Partial<Record<CatalogSlot, HardwareCharge>> = {};
    if (cassette) hardware.cassette = { price: cassette.price, basis: cassette.basis };
    if (bottomRail) hardware.bottom_rail = { price: bottomRail.price, basis: bottomRail.basis };
    if (control) hardware.control = { price: control.price, basis: control.basis };
    if (installation) {
      hardware.installation = { price: installation.price, basis: installation.basis };
    }

    // Dispatch to the blind type's own module (falls back to the
    // shared default when the type has no dedicated formula yet).
    // An incomplete blind has no formula price: it is stored at $0 base
    // with its hand-entered override and add-ons KEPT (so nothing typed
    // is lost) and `line_total` forced to 0 below, so it adds nothing to
    // the subtotal — matching the editor, which previews it as "—".
    const base = complete
      ? calculateBlindUnitPriceForType(it.blinds_type, {
          panels: it.panels as number[],
          height_cm: it.height_cm as number,
          material_price_per_sqm: material!.price,
          hardware,
          attributes,
        })
      : 0;
    const adjusted = applyPriceAdjustments({
      base,
      quantity: it.quantity,
      override: it.unit_price_override,
      addons: it.addons as Addon[],
    });
    return {
      item_type: 'blind',
      position,
      uid: it.uid ?? crypto.randomUUID(),
      hidden: it.hidden,
      room_name: it.room_name,
      blinds_type: it.blinds_type,
      panels: it.panels,
      height_cm: it.height_cm,
      material_id: it.material_id,
      material_name: material?.name ?? null,
      material_price_per_sqm: material?.price ?? null,
      // The rate columns keep their original names (migration 36 left
      // them alone: nothing reads them, and renaming would rewrite the
      // audit trail). The basis beside each is what makes the rate
      // readable — "$12" alone says nothing about what was charged.
      cassette_id: it.cassette_id,
      cassette_name: cassette?.name ?? null,
      cassette_price_per_m: cassette?.price ?? null,
      cassette_price_basis: cassette?.basis ?? null,
      bottom_rail_id: it.bottom_rail_id,
      bottom_rail_name: bottomRail?.name ?? null,
      bottom_rail_price_per_m: bottomRail?.price ?? null,
      bottom_rail_price_basis: bottomRail?.basis ?? null,
      control_id: it.control_id,
      control_name: control?.name ?? null,
      control_price_per_item: control?.price ?? null,
      control_price_basis: control?.basis ?? null,
      installation_id: it.installation_id,
      installation_name: installation?.name ?? null,
      installation_price_per_item: installation?.price ?? null,
      installation_price_basis: installation?.basis ?? null,
      title: '',
      preset_id: null,
      description: '',
      note: it.note,
      color: it.color,
      attributes,
      quantity: it.quantity,
      show_original_price: it.show_original_price,
      unit_price: adjusted.unit_price,
      base_unit_price: adjusted.base_unit_price,
      addons: adjusted.addons,
      line_total: complete ? adjusted.line_total : 0,
      ...lockColumns(base),
      ...quotedColumns,
    };
  });
}

/** Column selection for single-order reads (items + payments joined). */
const DETAIL_SELECT = '*, line_items(*), customer:customers(*), payments(*, etransfers(id, sender))';

/** Sums a payment ledger to 2dp. */
function sumPayments(payments: Array<{ amount: number | string }> | null | undefined): number {
  const total = (payments ?? []).reduce((acc, p) => acc + Number(p.amount), 0);
  return Math.round(total * 100) / 100;
}

/**
 * Defensive expiry: if a sent order's estimate validity date has
 * passed, mark it expired in the DB before returning it, so reads are
 * correct even if the daily cron hasn't run yet. Only `sent` orders
 * expire — once confirmed/paid, an order never lapses.
 */
export async function applyDefensiveExpiry(
  sb: SupabaseClient,
  order: { id: string; status: string; expiry_date: string }
): Promise<string> {
  const today = torontoDateISO();
  if (order.status === 'sent' && order.expiry_date < today) {
    await sb.from('orders').update({ status: 'expired' }).eq('id', order.id);
    return 'expired';
  }
  return order.status;
}

/**
 * Number-or-null coercion for a PostgREST numeric column, which arrives
 * as a string. The twin of `n` in `lib/priceLockStore.ts`, kept local
 * because that one is private to the lock store.
 */
function numberOrNull(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/** Extracts the first user-relevant message from a ZodError. */
function firstZodIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.join('.') || 'payload'}: ${issue.message}` : 'Invalid payload';
}

/**
 * Reads one full order (items ordered, payments oldest-first), annotated
 * for the incomplete-item rule: `incomplete_items` on the order and
 * `missing_fields` on each line (both empty/0 unless it is a draft).
 * Every route that returns an order goes through here, so the editor
 * cache and the Present view always see the annotation.
 *
 * The annotation is best-effort: this read often follows a COMMITTED
 * write (create, save, duplicate), and failing the response then would
 * invite a retry that repeats the write (a duplicate order). If the
 * scoping read behind the annotation throws, the order is returned
 * un-annotated — `incomplete_items` and `missing_fields` stay absent —
 * and the response keeps the shape callers already read (`data`/`error`
 * from the order read itself). The gates that enforce the invariant do
 * not use this function, so nothing is let through by the omission.
 */
async function readDetail(sb: SupabaseClient, id: string) {
  const result = await sb
    .from('orders')
    .select(DETAIL_SELECT)
    .eq('id', id)
    .order('position', { referencedTable: 'line_items' })
    .order('paid_on', { referencedTable: 'payments' })
    .maybeSingle();
  if (result.data) {
    try {
      await annotateOrderCompleteness(sb, result.data as Record<string, unknown>);
    } catch {
      // Best-effort annotation — see the JSDoc. The write already succeeded.
    }
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

/** Statuses selectable as a direct `?status=` filter. */
const LIST_STATUSES = ['draft', 'sent', 'awaiting_payment', 'in_progress', 'ready', 'installed', 'expired'];

/**
 * The `?status=` and `?q=` filters shared by the flat list (Orders page)
 * and the grouped list (Estimates page), so both match the same rows.
 *
 * status: `all`/empty = no filter; `active` = draft + sent; `confirmed` =
 * every confirmed stage (the Orders page's "All"); any `LIST_STATUSES`
 * value = that status. q: order number, or a customer first/last name
 * (resolved to ids first), sanitised for PostgREST `or()` (AI_GUIDELINES §2).
 *
 * `query` is a supabase-js filter builder, typed loosely because the
 * builder's generic type differs per select string.
 */
async function applyListFilters(
  sb: SupabaseClient,
  query: any,
  status: string,
  rawQ: string
): Promise<any> {
  if (status === 'active') query = query.in('status', ['draft', 'sent']);
  else if (status === 'confirmed') query = query.in('status', [...CONFIRMED]);
  else if (LIST_STATUSES.includes(status)) query = query.eq('status', status);

  const tokens = searchTokens(rawQ);
  if (tokens.length) {
    // Resolve customers by every word first (name, email, phone, address),
    // then match the order number directly or any of those customers.
    let customers: any = sb.from('customers').select('id').limit(50);
    for (const token of tokens) customers = customers.or(customerMatchClause(token));
    const { data: matches } = await customers;
    const ids = ((matches ?? []) as Array<{ id: string }>).map((m) => m.id);
    const phrase = tokens.join(' ');
    query = ids.length
      ? query.or(`order_number.ilike.%${phrase}%,customer_id.in.(${ids.join(',')})`)
      : query.ilike('order_number', `%${phrase}%`);
  }
  return query;
}

/**
 * Lists orders with status tab + search filters, newest issue date
 * (`order_date`) first. `order_date` is a plain date, so same-day
 * orders fall back to newest-created first. Sorting happens here, not
 * in the web list, so the 100-row cap keeps the most recent orders
 * rather than an arbitrary slice. `status=confirmed` selects every
 * confirmed stage — the Orders page's "All" tab.
 */
app.get('/', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  let query = sb
    .from('orders')
    .select('*, customer:customers(id, first_name, last_name), payments(amount)')
    .order('order_date', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(100);

  query = await applyListFilters(sb, query, c.req.query('status') ?? '', c.req.query('q') ?? '');

  const { data, error } = await query;
  if (error) return c.json({ error: error.message }, 500);
  // Attach a derived amount_paid so list rows can show a balance chip.
  const rows = (data ?? []).map((o: Record<string, any>) => ({
    ...o,
    amount_paid: sumPayments(o.payments),
  }));
  // Drafts carry `incomplete_items` so the list shows "Incomplete"
  // instead of a total that silently leaves those items out.
  try {
    await attachIncompleteCounts(sb, rows);
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Could not read items' }, 500);
  }
  return c.json({ data: rows });
});

/** Tabs the grouped Estimates page offers. */
const GROUP_TABS = ['all', 'active', 'confirmed', 'expired'];

/**
 * Hard cap on rows read for grouping. Rows are read newest-created
 * first, so on a very large history the customers whose newest estimate
 * is oldest fall off — acceptable at this business's scale, and the web
 * pages 15 groups at a time over what is returned.
 */
const GROUP_ROW_CAP = 500;

/**
 * Estimates grouped by customer for the staff Estimates page (spec
 * 2026-10-20 rev. 2026-10-22). Customers come newest-estimate-created
 * first; each group's estimates newest-created first (`lib/orderGroups`).
 * Same filters as `GET /` via `applyListFilters`; rows carry the derived
 * `amount_paid` like the flat list. MUST stay registered before `/:id`
 * (AI_GUIDELINES rule 8).
 */
app.get('/grouped', async (c) => {
  const status = c.req.query('status') ?? 'all';
  if (!GROUP_TABS.includes(status)) return c.json({ error: 'Unknown tab' }, 400);
  const sb = createSupabaseAdmin(c.env);
  let query = sb
    .from('orders')
    .select('*, customer:customers(id, first_name, last_name, email, phone), payments(amount)')
    .order('created_at', { ascending: false })
    .limit(GROUP_ROW_CAP);
  query = await applyListFilters(sb, query, status, c.req.query('q') ?? '');

  const { data, error } = await query;
  if (error) return c.json({ error: error.message }, 500);
  const rows = ((data ?? []) as Record<string, any>[]).map((o) => ({
    ...o,
    customer_id: String(o.customer_id),
    created_at: String(o.created_at),
    amount_paid: sumPayments(o.payments),
  }));
  // Same badge source as the flat list (see `GET /`).
  try {
    await attachIncompleteCounts(sb, rows);
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Could not read items' }, 500);
  }
  return c.json({ data: groupOrdersByCustomer(rows) });
});

/**
 * Staff preview of the customer page — the payload behind the order
 * page's "Customer View" button (`/customer/:token?preview=1`).
 *
 * Serves exactly what `GET /public/estimate/:token` would (one builder,
 * `lib/publicEstimate.ts`), for ANY status including `draft`. It exists
 * because the public route refuses drafts: previewing before sending is
 * the point of the button, but an unsent estimate must not be readable
 * by token alone. Lives under `/api/*`, so it needs a staff JWT.
 * MUST stay registered before `/:id` (AI_GUIDELINES rule 8).
 */
app.get('/preview/:token', async (c) => {
  const token = c.req.param('token');
  if (!PUBLIC_TOKEN_RE.test(token)) return c.json({ error: 'Estimate not found' }, 404);
  const sb = createSupabaseAdmin(c.env);
  const order = await loadOrderByPublicToken(sb, token);
  if (!order) return c.json({ error: 'Estimate not found' }, 404);
  const status = await applyDefensiveExpiry(sb, order);
  const built = await buildPublicEstimatePayload(sb, order, status);
  if ('error' in built) return c.json({ error: 'Could not build the preview.' }, 500);
  return c.json(built);
});

/** Order numbers look like `M2010-126`; anything else is refused before a query. */
const ORDER_NUMBER_RE = /^[A-Za-z0-9-]{1,32}$/;

/**
 * Returns one order by its human order number — the lookup behind the
 * staff URL `/<customer-slug>/<order-number>`. The number is unique (DB
 * index), so it is authoritative; the slug in the web URL is cosmetic.
 * MUST stay registered before `/:id` (AI_GUIDELINES rule 8). Same payload
 * as `GET /:id`, including defensive expiry and amount_paid.
 */
app.get('/by-number/:orderNumber', async (c) => {
  const orderNumber = c.req.param('orderNumber');
  if (!ORDER_NUMBER_RE.test(orderNumber)) return c.json({ error: 'Invalid order number' }, 400);
  const sb = createSupabaseAdmin(c.env);
  const { data, error } = await sb
    .from('orders')
    .select(DETAIL_SELECT)
    .eq('order_number', orderNumber)
    .order('position', { referencedTable: 'line_items' })
    .order('paid_on', { referencedTable: 'payments' })
    .maybeSingle();
  if (error) return c.json({ error: error.message }, 500);
  if (!data) return c.json({ error: 'Order not found' }, 404);
  await annotateOrderCompleteness(sb, data as Record<string, unknown>);
  data.status = await applyDefensiveExpiry(sb, data);
  data.amount_paid = sumPayments(data.payments);
  Object.assign(data, await revisionDetailFields(sb, data.id, holdsPriceLock(data.status)));
  return c.json({ data });
});

/**
 * The create path shared by `POST /` and `POST /:id/duplicate`.
 *
 * Both routes must produce an order the same way — server-priced from
 * catalog ids, dated and expiring by the company default, numbered by
 * the daily counter with the UNIQUE-index retry, line items inserted
 * with a uniform column set — so the sequence lives here once rather
 * than being mirrored in a second route that could drift.
 *
 * Returns a discriminated result rather than a `Response` so each caller
 * keeps its own status code and body shape; the caller is also
 * responsible for reading the finished order back.
 *
 * @param sb         Service-role client.
 * @param input      An already-parsed `orderSchema` payload.
 * @param logMessage The first line of the new order's activity trail.
 */
async function createOrderFromInput(
  sb: SupabaseClient,
  input: z.infer<typeof orderSchema>,
  logMessage: string
): Promise<{ order: Record<string, unknown> } | { error: string; status: 400 | 500 }> {
  // Resolve dates: default order_date = today, expiry = +default_expiry_days.
  const order_date = input.order_date ?? torontoDateISO();
  let expiry_date = input.expiry_date;
  if (!expiry_date) {
    const { data: company } = await sb
      .from('company_settings')
      .select('default_expiry_days')
      .eq('id', 1)
      .single();
    const d = parseDateOnly(order_date);
    d.setDate(d.getDate() + (company?.default_expiry_days ?? 14));
    expiry_date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  if (expiry_date < order_date) {
    return { error: 'Expiry date cannot be before the order date.', status: 400 };
  }

  let rows: LineItemRow[];
  try {
    // Every create — POST / and /duplicate — makes a draft.
    rows = await resolveLineItems(sb, input.line_items, undefined, undefined, true);
  } catch (e) {
    return {
      error: e instanceof Error ? e.message : 'Invalid line items',
      status: 400,
    };
  }
  // A hidden item is priced and stored like any other, but it is not
  // part of what the customer is being charged — so it never reaches the
  // subtotal. Mirrored by the live preview in the web OrderDetail.
  const totals = calculateTotals(
    rows.filter((r) => !r.hidden).map((r) => r.line_total),
    input.discount_type,
    input.discount_value
  );

  // Insert with order-number retry: the UNIQUE index is the hard
  // guarantee against two creates racing; on 23505 we bump N and retry.
  // N starts after the highest number in use, not after the row count,
  // which falls behind the numbers once orders are deleted.
  const numberDate = parseDateOnly(order_date);
  const { data: sameDay, error: numberError } = await sb
    .from('orders')
    .select('order_number')
    .ilike('order_number', orderNumberPattern(numberDate));
  if (numberError) return { error: numberError.message, status: 500 };
  const firstN = nextOrderSequence(numberDate, (sameDay ?? []).map((o) => String(o.order_number)));
  let order: Record<string, unknown> | null = null;
  let lastError = 'Could not create order.';
  for (let n = firstN; n < firstN + 5; n++) {
    const order_number = generateOrderNumber(numberDate, n);
    const { data, error } = await sb
      .from('orders')
      .insert({
        order_number,
        customer_id: input.customer_id,
        title: normalizeOrderTitle(input.title) ?? null,
        order_date,
        expiry_date,
        discount_type: input.discount_type,
        discount_value: input.discount_value,
        ...totals,
      })
      .select()
      .single();
    if (data) {
      order = data;
      break;
    }
    lastError = error?.message ?? lastError;
    if (error?.code !== '23505') return { error: lastError, status: 500 };
  }
  if (!order) return { error: lastError, status: 500 };

  if (rows.length) {
    const { error: liError } = await sb
      .from('line_items')
      .insert(rows.map((r) => ({ ...r, order_id: order!.id })));
    if (liError) {
      await sb.from('orders').delete().eq('id', order.id); // best-effort cleanup
      return { error: liError.message, status: 500 };
    }
  }

  await logOrderEvent(sb, order.id as string, logMessage);
  return { order };
}

/** Creates an order with server-generated order number + pricing. */
app.post('/', async (c) => {
  const parsed = createOrderSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const sb = createSupabaseAdmin(c.env);

  const result = await createOrderFromInput(sb, parsed.data, 'Order created.');
  if ('error' in result) return c.json({ error: result.error }, result.status);

  const { data: full } = await readDetail(sb, result.order.id as string);
  return c.json({ data: full ?? result.order }, 201);
});

/**
 * Returns one order with line items + customer + payments, plus the
 * `revisions` history and `unsent_changes` (see `revisionDetailFields`).
 */
app.get('/:id', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const { data, error } = await readDetail(sb, c.req.param('id'));
  if (error) return c.json({ error: error.message }, 500);
  if (!data) return c.json({ error: 'Order not found' }, 404);
  data.status = await applyDefensiveExpiry(sb, data);
  data.amount_paid = sumPayments(data.payments);
  Object.assign(data, await revisionDetailFields(sb, data.id, holdsPriceLock(data.status)));
  return c.json({ data });
});

/**
 * Returns one revision's staff-only restore copy, `{ rev_no, source }`,
 * for the editor's Restore (see `lib/orderRestore.ts`); 404 when the
 * revision is not this order's.
 */
app.get('/:id/revisions/:revisionId', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const res = await loadRevisionSource(sb, c.req.param('id'), c.req.param('revisionId'));
  if ('error' in res) return c.json({ error: res.error }, res.status);
  return c.json({ data: res.data });
});

/** The 409 wording when a save was made from a screen that is out of date. */
const VERSION_CONFLICT_ERROR = 'This order was changed somewhere else after you opened it.';

/**
 * Updates an order — editable at ANY lifecycle stage, with full server
 * recalc. Extending an `expired` estimate's validity date back to today
 * or later revives it to `draft` (a clean re-start — deliberately NOT
 * `sent`, since nothing has been re-sent to the customer yet); every
 * other status is preserved. See the revive note at the `update` call.
 * `restore_from_revision` makes the save a revision restore: untouched
 * items keep that revision's locked prices (`lib/orderRestore.ts`).
 * The write is a single `save_order_with_items` call; a stale `expected_version` is a 409 with `code: 'version_conflict'` and nothing written.
 */
app.put('/:id', async (c) => {
  const parsed = orderSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const input = parsed.data;
  const id = c.req.param('id');
  const sb = createSupabaseAdmin(c.env);

  // The line items come along so the hand-entered money on them can be
  // diffed against what is about to replace them; they are read BEFORE
  // the wholesale delete below, which is the only chance to see them.
  const { data: existing } = await sb
    .from('orders')
    // Kept on ONE line: supabase-js parses the select string at the type
    // level, and a concatenated one degrades the row type to
    // `GenericStringError`, taking `status` and `line_items` with it.
    // `line_items(*)` rather than a column list: a confirmed order's
    // price locks are re-applied from these rows, and that needs the
    // catalog snapshot columns as well as the two lock columns.
    .select('id, status, expiry_date, customer_id, public_token, line_items(*)')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);

  const restore = input.restore_from_revision
    ? await planRestore(sb, id, input.restore_from_revision, existing.status)
    : null;
  if (restore && !restore.ok) return c.json({ error: restore.error }, restore.status);

  const order_date = input.order_date ?? torontoDateISO();
  const expiry_date = input.expiry_date ?? existing.expiry_date;
  if (expiry_date < order_date) {
    return c.json({ error: 'Expiry date cannot be before the order date.' }, 400);
  }

  // Visibility is a pre-confirmation decision. Once an order is an
  // invoice, hiding or showing a line would silently move a total the
  // customer has already been quoted — and, while money is owed, the
  // balance they are paying against. Every other edit stays legal at
  // every stage; `POST /:id/unconfirm` is the way back.
  //
  // The comparison is by `uid`, never by position: the line items are
  // replaced wholesale below, so positions shift whenever an item is
  // added, removed or reordered, and a position-based diff would reject
  // those edits too.
  if (isConfirmed(existing.status)) {
    const previous = new Map<string, boolean>(
      ((existing.line_items ?? []) as Record<string, unknown>[]).map((li) => [
        String(li.uid),
        Boolean(li.hidden),
      ])
    );
    const changed = input.line_items.some((it) => {
      const before = it.uid ? previous.get(it.uid) : undefined;
      // An item this order has never seen is new: it may join a confirmed
      // order, but not already hidden — that would be the same silent
      // total move by another route.
      return before === undefined ? it.hidden : it.hidden !== before;
    });
    if (changed) {
      return c.json(
        { error: 'Visibility can only be changed before the order is confirmed.' },
        400
      );
    }
  }

  // Reviving a lapsed estimate: pushing an `expired` order's validity
  // date to today-or-later returns it to `draft`. Decided HERE, above the
  // pricing, because a revived estimate is a fresh quote — it goes back
  // to live pricing in the same save that revives it.
  const today = torontoDateISO();
  const reviveToDraft = existing.status === 'expired' && expiry_date >= today;

  // From `sent` onward every item keeps the price it was QUOTED at, so
  // neither a later pricing-formula change nor a catalog edit can move
  // what the customer was shown. Only an item whose OWN pricing inputs
  // were edited is re-priced — and re-locked at the new figure. See
  // `lib/priceLock.ts` for the fingerprint that decides this.
  const priorRows = (existing.line_items ?? []) as Record<string, unknown>[];
  const currentLocks =
    holdsPriceLock(existing.status) && !reviveToDraft ? buildLockMap(priorRows) : undefined;
  // A restore prices untouched items at the revision's own locks.
  const locks = restore?.ok ? overlayRevisionLocks(currentLocks, restore.source) : currentLocks;

  // In lockstep with `locks`, and for the same reason: both describe an
  // order whose prices are frozen. On a draft — or on the revive that
  // turns one back into a draft — there is nothing to carry forward and
  // nothing to grandfather, because the locks and the quoted stamps have
  // been released.
  const prior: PriorItems | undefined = locks
    ? {
        uids: new Set(priorRows.filter((li) => li.uid).map((li) => String(li.uid))),
        quoted: buildQuotedMap(priorRows),
      }
    : undefined;

  let rows: LineItemRow[];
  try {
    // Incomplete items may live only on a draft (spec 2026-11-02): a
    // draft stays one, and so does an expired estimate revived here.
    const allowIncomplete = existing.status === 'draft' || reviveToDraft;
    rows = await resolveLineItems(sb, input.line_items, locks, prior, allowIncomplete);
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Invalid line items' }, 400);
  }
  // A hidden item is priced and stored like any other, but it is not
  // part of what the customer is being charged — so it never reaches the
  // subtotal. Mirrored by the live preview in the web OrderDetail.
  const totals = calculateTotals(
    rows.filter((r) => !r.hidden).map((r) => r.line_total),
    input.discount_type,
    input.discount_value
  );

  // Draft, not `sent`, on purpose — no fresh estimate has reached the
  // customer yet, so sending the estimate by email is the only path back to
  // `sent`. This is the exact inverse of the `expiry_date < today` rule
  // that expired it in `applyDefensiveExpiry`; a still-past date leaves
  // the order expired (and its prices frozen), and no non-expired status
  // is ever rewritten here.
  //
  // The public token is a capability for ONE customer's view of this
  // order. If the order is re-assigned, the link the previous customer
  // holds would start showing the new customer's name, address and
  // quote, so it is replaced. The new customer gets the new link with
  // the next send.
  const customerChanged = existing.customer_id !== input.customer_id;
  const retireLink = customerChanged && Boolean(existing.public_token);
  const fields = {
    customer_id: input.customer_id,
    ...(retireLink ? { public_token: crypto.randomUUID() } : {}),
    ...titlePatch(input.title),
    order_date,
    expiry_date,
    discount_type: input.discount_type,
    discount_value: input.discount_value,
    // Every save drops the order-total notice's dismissal: staff asked
    // for a dismissed notice to stay quiet only until the next save,
    // so after one it is measured against the stamp again and speaks
    // if the total still differs from what the customer was sent.
    quoted_notice_ack_total: null,
    // A revived estimate is a fresh quote: the lock columns, the quoted
    // stamp and its acknowledgement go null through the line-item
    // replacement (no `locks`, no `prior`), and the order's own stamp has
    // to follow them or a notice would measure against a figure nobody
    // was sent.
    ...(reviveToDraft ? { status: 'draft', quoted_total: null } : {}),
    ...totals,
  };

  // ONE transaction (migration 55): the order's fields and the wholesale
  // line-item replacement succeed or fail together, and a save made from
  // an out-of-date screen is refused before anything is written.
  const { error: saveError } = await sb.rpc('save_order_with_items', {
    p_order_id: id,
    p_fields: fields,
    p_items: rows,
    p_expected_version: input.expected_version ?? null,
  });
  if (saveError) {
    if (saveError.message === 'version_conflict') {
      return c.json({ error: VERSION_CONFLICT_ERROR, code: 'version_conflict' }, 409);
    }
    return c.json({ error: saveError.message }, 500);
  }

  await logOrderEvent(sb, id, `Order edited (was ${existing.status}).`);
  if (retireLink) {
    await logOrderEvent(sb, id, 'Customer changed — the previous customer link was retired.');
  }
  if (customerChanged) await moveVisitToCustomer(sb, id, input.customer_id);
  if (restore?.ok) await logOrderEvent(sb, id, restoreLogLine(restore.rev_no));
  if (reviveToDraft) {
    await logOrderEvent(sb, id, 'Expiry extended to today or later — estimate revived to draft.');
  }

  // Hand-entered money is the one thing on an order that no formula can
  // explain afterwards, so every override and add-on change gets its own
  // line in the trail. Ordered by position, matching the editor.
  const previousItems = ((existing.line_items ?? []) as Record<string, unknown>[])
    .slice()
    .sort((a, b) => Number(a.position) - Number(b.position))
    .map((li) => ({
      unit_price: Number(li.unit_price),
      base_unit_price: li.base_unit_price === null ? null : Number(li.base_unit_price),
      addons: (li.addons ?? []) as Addon[],
    }));
  const nextItems = rows.map((r) => ({
    unit_price: Number(r.unit_price),
    base_unit_price: r.base_unit_price === null ? null : Number(r.base_unit_price),
    addons: (r.addons ?? []) as Addon[],
  }));
  for (const message of describePriceChanges(previousItems, nextItems)) {
    await logOrderEvent(sb, id, message);
  }

  const { data: full, error: readError } = await readDetail(sb, id);
  if (readError) return c.json({ error: readError.message }, 500);
  if (full) full.amount_paid = sumPayments(full.payments);
  return c.json({ data: full });
});

/** Returns an order's activity trail, newest first. */
app.get('/:id/logs', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const { data, error } = await sb
    .from('order_logs')
    .select('id, order_id, message, created_at, source, actor_email')
    .eq('order_id', c.req.param('id'))
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ data: data ?? [] });
});

/**
 * Columns of one change request as the staff card renders it. The row is
 * customer input plus a resolution stamp; there is nothing to withhold.
 */
const EDIT_REQUEST_COLUMNS = 'id, order_id, message, created_at, resolved_at';

/**
 * Reads an order's change requests newest-first.
 *
 * Newest-first because the card shows the OPEN ones and the most recent
 * ask is the one staff are most likely acting on. Resolved rows are
 * returned too — the caller decides what to show, and the same list
 * backs any future "show handled" affordance without a second endpoint.
 *
 * Capped at 200 like the activity trail; the public route caps OPEN
 * requests per order at 5, so this ceiling is only ever reached by a
 * long-lived order with many answered ones.
 */
app.get('/:id/edit-requests', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const { data, error } = await sb
    .from('order_edit_requests')
    .select(EDIT_REQUEST_COLUMNS)
    .eq('order_id', c.req.param('id'))
    .order('created_at', { ascending: false })
    .limit(200);
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ data: data ?? [] });
});

/**
 * Marks one change request handled (staff amended the order, or decided
 * no change was needed and said so off-system).
 *
 * Stamping `resolved_at` is the ONLY mutation this table ever receives
 * after insert — nothing is edited or deleted, so the row stays a
 * faithful record of what the customer asked for. The UPDATE is guarded
 * on `resolved_at is null` so a stale tab cannot re-stamp a request that
 * a colleague already closed, and on `order_id` so a request id from
 * another order cannot be resolved through this order's URL.
 *
 * Returns the refreshed list rather than the single row: the card that
 * calls this re-renders from the list, and one round-trip keeps it from
 * flickering through an empty state.
 *
 * 404 unknown order/request · 409 already resolved.
 */
app.post('/:id/edit-requests/:requestId/resolve', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const requestId = c.req.param('requestId');

  const { data: updated, error } = await sb
    .from('order_edit_requests')
    .update({ resolved_at: new Date().toISOString() })
    .eq('id', requestId)
    .eq('order_id', id)
    .is('resolved_at', null)
    .select('id')
    .maybeSingle();
  if (error) return c.json({ error: error.message }, 500);

  if (!updated) {
    // Nothing matched: either the request does not belong to this order
    // (or does not exist), or it was already closed. Distinguish the two
    // so staff see "already handled" instead of a bare "not found".
    const { data: existing } = await sb
      .from('order_edit_requests')
      .select('id, resolved_at')
      .eq('id', requestId)
      .eq('order_id', id)
      .maybeSingle();
    if (!existing) return c.json({ error: 'Change request not found' }, 404);
    return c.json({ error: 'That change request has already been resolved.' }, 409);
  }

  await logOrderEvent(sb, id, 'Change request marked resolved.');

  const { data, error: readError } = await sb
    .from('order_edit_requests')
    .select(EDIT_REQUEST_COLUMNS)
    .eq('order_id', id)
    .order('created_at', { ascending: false })
    .limit(200);
  if (readError) return c.json({ error: readError.message }, 500);
  return c.json({ data: data ?? [] });
});

/* ------------------------------------------------------------------ */
/* PDF, send, confirm/unconfirm, payments, complete                    */
/* ------------------------------------------------------------------ */

/**
 * Loads everything the PDF/email need for one order: the order with
 * ordered line items + customer + payments, and the company settings
 * row. Returns null when the order does not exist.
 */
async function loadOrderBundle(sb: SupabaseClient, id: string) {
  const [{ data: order }, { data: company }] = await Promise.all([
    readDetail(sb, id),
    sb.from('company_settings').select('*').eq('id', 1).single(),
  ]);
  if (!order || !company) return null;
  return { order, company };
}

/**
 * Maps a loaded bundle into the PDF module's input shape. `docType`
 * decides the document title (Estimate vs Invoice); the invoice
 * variant also carries the payment ledger and outstanding balance.
 *
 * `viewUrl` is the customer's order-page URL for the "View your order
 * online" button. Every caller already resolves the public token (they
 * either just minted it or reuse the stored one), so it is passed in
 * rather than derived here — this helper stays free of `c.env` and of
 * any database write.
 */
async function toPdfData(
  order: Record<string, any>,
  company: Record<string, any>,
  terms: string,
  viewUrl: string | null
): Promise<PdfDocumentData> {
  const amount_paid = sumPayments(order.payments);
  const total = Number(order.total);
  // Estimate until the order is confirmed; Invoice for every confirmed
  // stage (awaiting_payment onward), regardless of payments recorded.
  const docType: 'estimate' | 'invoice' = isConfirmed(order.status) ? 'invoice' : 'estimate';
  return {
    docType,
    order: {
      order_number: order.order_number,
      title: order.title ?? null,
      order_date: order.order_date,
      expiry_date: order.expiry_date,
      subtotal: Number(order.subtotal),
      discount_amount: Number(order.discount_amount),
      taxable_amount: Number(order.taxable_amount),
      tax_amount: Number(order.tax_amount),
      total,
      amount_paid,
      balance: Math.round((total - amount_paid) * 100) / 100,
    },
    payments: (order.payments ?? []).map((p: Record<string, any>) => ({
      amount: Number(p.amount),
      paid_on: p.paid_on,
      note: p.note ?? '',
    })),
    // Hidden items are dropped HERE, at the single assembly point every
    // document passes through, for the same reason `base_unit_price` is
    // masked below: a PDF's text layer is extractable whether or not the
    // row was ever drawn on a page.
    line_items: (order.line_items ?? [])
      .filter((li: Record<string, any>) => !li.hidden)
      .map((li: Record<string, any>) => ({
      ...li,
      quantity: Number(li.quantity),
      unit_price: Number(li.unit_price),
      line_total: Number(li.line_total),
      height_cm: li.height_cm === null ? null : Number(li.height_cm),
      addons: (li.addons ?? []).map((a: Record<string, any>) => ({
        label: String(a.label),
        price: Number(a.price),
      })),
      // Honour the per-item toggle HERE, at the single assembly point for
      // every document. The spread above would otherwise carry a hidden
      // original into the PDF, and a PDF's text layer is extractable
      // whether or not the figure was drawn.
      base_unit_price:
        li.show_original_price && li.base_unit_price !== null && li.base_unit_price !== undefined
          ? Number(li.base_unit_price)
          : null,
    })),
    customer: order.customer,
    company: {
      company_name: company.company_name || 'Blinds Nisa',
      logo_url: company.logo_url,
      email: company.email,
      phone: company.phone,
      address: company.address,
      hst_number: company.hst_number,
    },
    terms,
    logo: await fetchLogo(company.logo_url),
    viewUrl,
  };
}

/**
 * The leave-draft gate (spec 2026-11-02): a 400 body naming the first
 * incomplete item while the order is a DRAFT, or null to proceed. Never
 * consulted for any other status — a sent or confirmed order is complete
 * by the invariant, and must not be re-judged against a later Settings
 * change. `rows` is passed when the caller already holds them.
 */
async function leaveDraftRefusal(
  sb: SupabaseClient,
  order: { id: string; status: string },
  rows?: readonly CompletenessInput[]
): Promise<{ error: string } | null> {
  if (order.status !== 'draft') return null;
  const message = rows ? await incompleteMessageFor(sb, rows) : await loadIncompleteMessage(sb, order.id);
  return message ? { error: message } : null;
}

/**
 * Streams the order as a downloadable PDF (Estimate, or Invoice once paid).
 *
 * The document carries the customer's order-page button, so this GET
 * mints and persists `public_token` when the order never had one —
 * exactly the reuse-or-mint rule the send routes and `POST
 * /:id/public-token` follow, and for the same reason: a link printed on
 * a document that leaves the building must resolve. Minting is logged
 * once; a download of an order that already has a token writes nothing.
 */
app.get('/:id/pdf', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const bundle = await loadOrderBundle(sb, id);
  if (!bundle) return c.json({ error: 'Order not found' }, 404);
  const refusal = await leaveDraftRefusal(sb, bundle.order, bundle.order.line_items as CompletenessInput[]);
  if (refusal) return c.json(refusal, 400);
  const terms = bundle.order.terms_snapshot ?? bundle.company.terms_and_conditions ?? '';

  const publicToken: string = bundle.order.public_token ?? crypto.randomUUID();
  if (!bundle.order.public_token) {
    const { error } = await sb.from('orders').update({ public_token: publicToken }).eq('id', id);
    if (error) return c.json({ error: error.message }, 500);
    await logOrderEvent(sb, id, 'Customer view link created.');
  }
  const viewUrl = `${c.env.APP_URL}/customer/${publicToken}`;

  try {
    const data = await toPdfData(bundle.order, bundle.company, terms, viewUrl);
    const pdf = await buildDocumentPdf(data);
    // Re-slice into a plain ArrayBuffer — Hono's body type rejects
    // Uint8Array<ArrayBufferLike> views directly.
    const body = pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer;
    const label = data.docType === 'invoice' ? 'invoice' : 'estimate';
    return c.body(body, 200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${bundle.order.order_number}-${label}.pdf"`,
    });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'PDF generation failed' }, 500);
  }
});

/**
 * Marks the estimate as sent WITHOUT emailing anything — a status-only
 * `draft → sent` transition.
 *
 * This backs the Progress-timeline advance control, for estimates handed
 * over in person, printed, or delivered through some other channel. The
 * "Estimate Ready" email belongs exclusively to the customer-scoped send
 * (`POST /api/customers/:id/send-estimates`):
 * advancing the lifecycle stage must never put mail in a customer's
 * inbox, otherwise a consultant tidying up the pipeline silently emails
 * people.
 *
 * Differences from the emailed send, all deliberate: no customer email
 * address is required (nothing is delivered), and no `public_token` is
 * minted — "Customer View" or a later send does that. The shop terms ARE
 * frozen here (`ensureTermsSnapshot`): the customer may be given the link
 * by hand, and must see and accept the same terms. The lapsed-
 * expiry guard mirrors the emailed send because `applyDefensiveExpiry`
 * flips a `sent` order whose validity date has passed straight to
 * `expired` on the next read, which would make this action look broken.
 */
app.post('/:id/mark-sent', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const { data: existing } = await sb
    .from('orders')
    .select('id, status, expiry_date')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);
  if (!EDITABLE.includes(existing.status)) {
    return c.json({ error: `A ${existing.status} order cannot be marked as sent.` }, 409);
  }
  const today = torontoDateISO();
  if (existing.expiry_date < today) {
    return c.json({ error: 'This estimate has expired — update the expiry date first.' }, 400);
  }
  const refusal = await leaveDraftRefusal(sb, existing);
  if (refusal) return c.json(refusal, 400);

  // Handed over in person is still handed over: the prices freeze here
  // exactly as they do on a real emailed send, and the quoted figures are
  // re-stamped — this IS a send, so any price-update notice the editor was
  // showing has just been answered by the document the customer now has.
  const freezeError = await freezeOrderPrices(sb, id);
  if (freezeError) return c.json({ error: freezeError }, 500);
  const termsError = await ensureTermsSnapshot(sb, id);
  if (termsError) return c.json({ error: termsError }, 500);
  const stampError = await stampSent(sb, id, 'overwrite', 'manual');
  if (stampError) return c.json({ error: stampError }, 500);

  const { error } = await sb
    .from('orders')
    .update({ status: 'sent', sent_at: new Date().toISOString() })
    .eq('id', id);
  if (error) return c.json({ error: error.message }, 500);

  await logOrderEvent(sb, id, 'Marked as sent (no email).');
  await logOrderEvent(sb, id, 'Item prices locked at send.');

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/**
 * Returns the order's public capability token, minting one if it has
 * none yet.
 *
 * Exists so staff can preview the customer's page BEFORE the estimate is
 * sent: `public_token` is normally created by the send, and without this
 * the "Customer View" button would have nothing to open on a draft.
 *
 * Idempotent and inert — it never changes `status`, never emails, and a
 * second call returns the same token and logs nothing. Minting IS
 * logged, once, because it brings a customer-reachable URL into
 * existence and that is worth a line in the trail.
 */
/**
 * Which notice is being dismissed: one line item's, by `uid`, or — with
 * no `uid` at all — the order total's.
 *
 * `.strict()`, and it carries NO figure: the acknowledged price is read
 * from the order's own rows, exactly as every other money decision is
 * (AI_GUIDELINES §1). A client that could name the figure could silence
 * a notice about a price it had made up.
 */
const dismissNoticeSchema = z.object({ uid: z.string().uuid().optional() }).strict();

/**
 * Dismisses a price-update notice — the amber "$200.00 → $220.00" line
 * in the editor — by recording the figure staff acknowledged
 * (`quoted_notice_ack_base` on the item, `quoted_notice_ack_total` on
 * the order; migration 48).
 *
 * A figure rather than a flag, so dismissing settles THIS move and not
 * every move after it: if the price shifts again, today's figure no
 * longer matches the acknowledged one and the notice returns. Sending
 * the estimate again clears the acknowledgement along with the stamp it
 * answered, and every save (`PUT /:id`) clears the ORDER-TOTAL
 * acknowledgement, so a dismissed total notice stays quiet only until
 * the next save.
 *
 * The acknowledged figure is the one the ORDER currently holds, not
 * whatever the editor happens to be previewing. So dismissing while an
 * unsaved edit is on screen settles the saved price, and saving that
 * edit raises the notice again at the new figure — which is right: it is
 * a different price from the one that was dismissed.
 *
 * Idempotent, and permitted at any status: a draft carries no stamp, so
 * it has no notice to dismiss and the write is inert — and it is cleared
 * when the locks are released either way.
 *
 * 404 on an unknown order, or on a `uid` this order does not have.
 */
app.post('/:id/dismiss-price-notice', async (c) => {
  const parsed = dismissNoticeSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');

  const { data: existing } = await sb
    .from('orders')
    .select('id, total, line_items(id, uid, base_unit_price, unit_price)')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);

  const { uid } = parsed.data;
  if (uid) {
    const rows = (existing.line_items ?? []) as Record<string, unknown>[];
    const row = rows.find((li) => String(li.uid) === uid);
    if (!row) return c.json({ error: 'Line item not found' }, 404);
    const ack = numberOrNull(row.base_unit_price) ?? numberOrNull(row.unit_price) ?? 0;
    const { error } = await sb
      .from('line_items')
      .update({ quoted_notice_ack_base: ack })
      .eq('id', row.id as string);
    if (error) return c.json({ error: error.message }, 500);
    await logOrderEvent(sb, id, `Price-update notice dismissed for an item at $${ack}.`);
  } else {
    const ack = numberOrNull(existing.total) ?? 0;
    const { error } = await sb
      .from('orders')
      .update({ quoted_notice_ack_total: ack })
      .eq('id', id);
    if (error) return c.json({ error: error.message }, 500);
    await logOrderEvent(sb, id, `Order total price-update notice dismissed at $${ack}.`);
  }

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

app.post('/:id/public-token', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');

  const { data: existing } = await sb
    .from('orders')
    .select('id, public_token')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);

  if (existing.public_token) {
    return c.json({ data: { public_token: existing.public_token } });
  }

  const token = crypto.randomUUID();
  const { error } = await sb.from('orders').update({ public_token: token }).eq('id', id);
  if (error) return c.json({ error: error.message }, 500);

  await logOrderEvent(sb, id, 'Customer view link created.');
  return c.json({ data: { public_token: token } });
});

/**
 * Emails the customer their invoice (confirmed orders only) with the
 * Invoice PDF attached and an optional consultant note. This is a
 * document re-send: the order's lifecycle stage is NOT changed. The
 * public token is reused (minted if the order was never emailed) so the
 * online view link keeps working.
 */
app.post('/:id/send-invoice', async (c) => {
  const parsed = sendMessageSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const message = parsed.data.message;
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const bundle = await loadOrderBundle(sb, id);
  if (!bundle) return c.json({ error: 'Order not found' }, 404);
  const { order, company } = bundle;

  if (!isConfirmed(order.status)) {
    return c.json(
      { error: `An invoice can only be sent for a confirmed order (this one is ${order.status}).` },
      409
    );
  }
  const email = order.customer?.email;
  if (!email) return c.json({ error: 'This customer has no email address.' }, 400);
  if (!isEmailOn('invoice', { shop: company, order })) {
    return c.json({ error: emailOffMessage('invoice', order.order_number) }, 409);
  }

  const publicToken: string = order.public_token ?? crypto.randomUUID();
  const terms: string = order.terms_snapshot ?? company.terms_and_conditions ?? '';
  const viewUrl = `${c.env.APP_URL}/customer/${publicToken}`;

  // Server-authoritative money: both figures derive from the DB ledger,
  // so a deposit already received is not presented as still owed.
  const paidToDate = sumPayments(order.payments);
  const balance = Math.round((Number(order.total) - paidToDate) * 100) / 100;

  let pdf: Uint8Array;
  try {
    // toPdfData renders an Invoice because the order is confirmed.
    pdf = await buildDocumentPdf(await toPdfData(order, company, terms, viewUrl));
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'PDF generation failed' }, 500);
  }

  try {
    await sendEmail(c.env, {
      kind: 'invoice',
      switches: { shop: company, order },
      to: email,
      subject: `Your invoice ${order.order_number} from ${company.company_name || 'Blinds Nisa'}`,
      html: buildInvoiceEmailHtml({
        company: brandFromSettings(company),
        customerFirstName: greetingName(order.customer),
        orderNumber: order.order_number,
        orderTotal: Number(order.total),
        paidToDate,
        balance,
        viewUrl,
        message,
      }),
      attachments: [
        {
          filename: `${order.order_number}-invoice.pdf`,
          content: toBase64(pdf),
        },
      ],
    });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Email send failed' }, 502);
  }

  // Persist the token (and terms snapshot) if this order had never been
  // emailed; the lifecycle status is deliberately left unchanged.
  if (!order.public_token) {
    const { error } = await sb
      .from('orders')
      .update({ public_token: publicToken, terms_snapshot: terms })
      .eq('id', id);
    if (error) return c.json({ error: error.message }, 500);
  }

  await logOrderEvent(sb, id, `Invoice emailed to ${email}.`);

  const { data: updated } = await readDetail(sb, id);
  if (updated) updated.amount_paid = sumPayments(updated.payments);
  return c.json({ data: updated });
});

/** User confirm — moves a draft/sent order into awaiting_payment. */
app.post('/:id/confirm', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const { data: existing } = await sb
    .from('orders')
    .select('id, status')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);
  if (!EDITABLE.includes(existing.status)) {
    return c.json({ error: `Order is already ${existing.status}.` }, 409);
  }
  const refusal = await leaveDraftRefusal(sb, existing);
  if (refusal) return c.json(refusal, 400);
  // Normally a no-op: a `sent` order froze its prices when the estimate
  // went out. It still runs because `/confirm` also accepts a `draft`
  // order — confirmed over the phone, never formally sent — and that
  // order must not reach awaiting_payment live-priced.
  const freezeError = await freezeOrderPrices(sb, id);
  if (freezeError) return c.json({ error: freezeError }, 500);
  // Only a draft needs its terms frozen here. One already sent keeps what
  // the customer was shown, even when that was nothing.
  if (existing.status === 'draft') {
    const termsError = await ensureTermsSnapshot(sb, id);
    if (termsError) return c.json({ error: termsError }, 500);
  }
  // `fill`, not `overwrite`: confirming is the customer accepting a quote
  // already made, so an existing stamp stays where the send put it and
  // any price-update notice stays visible.
  const stampError = await stampSent(sb, id, 'fill', 'stage');
  if (stampError) return c.json({ error: stampError }, 500);

  const { error } = await sb
    .from('orders')
    .update({ status: 'awaiting_payment', confirmed_at: new Date().toISOString() })
    .eq('id', id);
  if (error) return c.json({ error: error.message }, 500);

  await logOrderEvent(sb, id, 'Order confirmed.');

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/**
 * Duplicates an order into a NEW draft.
 *
 * The copy is produced by running the ordinary create path over a
 * payload derived from the stored rows, so its prices come from TODAY's
 * catalog rather than from the source order's snapshots — the same rule
 * that governs every other write. Only the commercial content travels:
 * customer, discount, and line items with their visibility flags and
 * hand-entered adjustments. Payments, the activity trail, the
 * appointment, warranty state, the public token and any cancellation
 * request belong to the source order's own history and are left there.
 *
 * A catalog row deleted since the source order was written surfaces as
 * the same readable 400 an ordinary save would give ("Selected material
 * no longer exists."), naming what needs fixing.
 */
app.post('/:id/duplicate', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const { data: source, error: readError } = await readDetail(sb, id);
  if (readError) return c.json({ error: readError.message }, 500);
  if (!source) return c.json({ error: 'Order not found' }, 404);

  // Parsed, never trusted: a row written under an older schema must fail
  // as a readable 400 rather than slip past validation on age alone.
  const parsed = orderSchema.safeParse(toDuplicateInput(source));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);

  const result = await createOrderFromInput(
    sb,
    parsed.data,
    `Duplicated from ${source.order_number}.`
  );
  if ('error' in result) return c.json({ error: result.error }, result.status);

  await logOrderEvent(sb, id, `Duplicated to ${result.order.order_number as string}.`);

  const { data: full } = await readDetail(sb, result.order.id as string);
  return c.json({ data: full ?? result.order }, 201);
});

/**
 * Reverses a confirmation (user-only): awaiting_payment → sent. Refused
 * with 409 once ANY payment is recorded — including one below the 50%
 * deposit, which leaves the order `awaiting_payment` with money on it.
 */
app.post('/:id/unconfirm', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const { data: existing } = await sb
    .from('orders')
    .select('id, status')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);
  if (existing.status !== 'awaiting_payment') {
    return c.json(
      { error: `Only an awaiting-payment order can be reversed (this one is ${existing.status}).` },
      409
    );
  }
  // An order can sit in `awaiting_payment` WITH money on it: a payment
  // below the 50% deposit is recorded but does not advance the status
  // (`lib/payments.ts`). Reversing then would put a paid-against order
  // back among the estimates, so the ledger is checked directly rather
  // than inferred from the status.
  const { count: paymentCount, error: countError } = await sb
    .from('payments')
    .select('id', { count: 'exact', head: true })
    .eq('order_id', id);
  if (countError) return c.json({ error: countError.message }, 500);
  if ((paymentCount ?? 0) > 0) {
    return c.json(
      {
        error:
          'A payment is recorded on this order, so the confirmation cannot be reversed. ' +
          'Delete the payment first if it was entered by mistake.',
      },
      409
    );
  }

  // Guarded on the status too. That narrows the race but does not close
  // it: a stage change landing after the read is not undone, but a
  // payment below the deposit threshold recorded between the count above
  // and this write leaves the order `awaiting_payment`, so this update
  // can still revert an order that now has money on it.
  const { error } = await sb
    .from('orders')
    .update({ status: 'sent', ...CONFIRMATION_CLEARED })
    .eq('id', id)
    .eq('status', 'awaiting_payment');
  if (error) return c.json({ error: error.message }, 500);

  // The frozen prices STAY: this lands the order back on `sent`, and the
  // customer is still holding the estimate that quoted them. Only a
  // revert all the way to `draft` releases a lock.
  await logOrderEvent(sb, id, 'Confirmation reversed.');

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/**
 * Records a payment against an order. Reaching the 50% deposit moves
 * awaiting_payment → in_progress (the automatic production trigger, in
 * `lib/payments.ts`); a smaller payment is recorded but leaves the order
 * awaiting_payment. The outstanding balance is derived from the ledger,
 * so it is returned but never stored. Payments are accepted at any
 * post-confirmation stage (awaiting_payment through installed). A
 * `client_key` makes the request idempotent; an `etransfer_id` is claimed
 * (`pending → applied`) before the payment is written and released if the
 * write fails. A payment typed in by hand that matches an e-Transfer
 * payment of the same amount dated within 3 days of its `paid_on` — or an
 * e-Transfer being applied that matches a hand-entered one — is a 409
 * `possible_duplicate` (nothing written, no claim taken) unless the
 * request carries `confirm_duplicate: true`; the `client_key` replay check
 * runs first.
 */
app.post('/:id/payments', async (c) => {
  const parsed = paymentSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const input = parsed.data;
  const id = c.req.param('id');
  const sb = createSupabaseAdmin(c.env);

  const { data: existing } = await sb
    .from('orders')
    .select('id, status')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);
  // Payments may be applied at any post-confirmation stage.
  if (!['awaiting_payment', 'in_progress', 'ready', 'installed'].includes(existing.status)) {
    return c.json(
      { error: `Payments can only be recorded on a confirmed order (this one is ${existing.status}).` },
      409
    );
  }

  const paid_on = input.paid_on ?? torontoDateISO();
  const outcome = await recordPaymentWithClaim(sb, id, existing.status, {
    amount: input.amount,
    paid_on,
    note: input.note,
    client_key: input.client_key,
    etransfer_id: input.etransfer_id,
    confirm_duplicate: input.confirm_duplicate,
  });
  if (outcome.kind === 'error') return c.json({ error: outcome.message }, 500);
  if (outcome.kind === 'conflict') return c.json({ error: outcome.message, code: outcome.code }, 409);
  if (outcome.kind === 'replay') {
    // Already recorded by an identical submit: answer with the order as it stands.
    const { data: current } = await readDetail(sb, id);
    if (current) current.amount_paid = sumPayments(current.payments);
    return c.json({ data: current });
  }

  await logOrderEvent(
    sb,
    id,
    input.confirm_duplicate
      ? `Payment of $${input.amount.toFixed(2)} recorded as a separate payment, confirmed by staff after a possible-duplicate warning.`
      : `Payment of $${input.amount.toFixed(2)} recorded.`
  );

  // If that payment settled the order, the customer's warranty is due.
  // Deliberately BEFORE readDetail so the refreshed order the UI caches
  // already carries warranty_sent_at. The payment is already committed,
  // so no warranty outcome may fail this request — a send failure is
  // recorded on the activity trail and left for staff to resend.
  const warranty = await issueWarrantyIfPaid(sb, c.env, id);
  if (warranty.status === 'failed') {
    await logOrderEvent(sb, id, `Warranty email failed: ${warranty.message}`);
  }

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data }, 201);
});

/**
 * Deletes a single payment from the ledger. If the order is
 * `in_progress` and this was the last payment, the status is
 * automatically reverted to `awaiting_payment`. An e-Transfer behind the
 * payment returns to the pending inbox.
 */
app.delete('/:id/payments/:paymentId', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const paymentId = c.req.param('paymentId');

  // Verify the payment exists and belongs to this order.
  const { data: payment } = await sb
    .from('payments')
    .select('id, order_id, amount')
    .eq('id', paymentId)
    .eq('order_id', id)
    .maybeSingle();
  if (!payment) return c.json({ error: 'Payment not found on this order.' }, 404);

  // Releases any e-Transfer behind the payment before it goes, and
  // restores the link if the delete fails. See lib/paymentDelete.ts.
  const deleted = await deletePaymentReleasingEtransfer(sb, id, paymentId);
  if (deleted.status === 'failed') return c.json({ error: deleted.message }, 500);

  // Auto-revert: if the order is in_progress and no payments remain,
  // roll back to awaiting_payment.
  const { data: order } = await sb
    .from('orders')
    .select('id, status')
    .eq('id', id)
    .maybeSingle();
  if (order && order.status === 'in_progress') {
    const { count } = await sb
      .from('payments')
      .select('id', { count: 'exact', head: true })
      .eq('order_id', id);
    if (count === 0) {
      await sb.from('orders').update({ status: 'awaiting_payment' }).eq('id', id);
    }
  }

  await logOrderEvent(sb, id, `Payment of $${Number(payment.amount).toFixed(2)} deleted.`);
  await withdrawWarrantyIfOwing(sb, id);

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/**
 * Emails the customer a branded receipt for ONE recorded payment, with
 * an optional consultant note. Paid-to-date and the remaining balance
 * are computed server-side from the payments ledger and the order total
 * — nothing money-related is accepted from the client (AUTHORITATIVE
 * PRICING rule). The order's lifecycle stage is NOT changed. The public
 * token is reused (minted + persisted if the order was never emailed,
 * exactly like send-invoice) so the "View your order" link always works.
 *
 * Email-then-persist ordering: `payments.receipt_sent_at` is stamped and
 * the activity log written ONLY after Resend confirms the send; a failed
 * send returns 502 and leaves the payment row untouched. Resending is
 * always allowed — the stamp simply moves forward.
 */
app.post('/:id/payments/:paymentId/receipt', async (c) => {
  const parsed = sendMessageSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const message = parsed.data.message;
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const paymentId = c.req.param('paymentId');
  const bundle = await loadOrderBundle(sb, id);
  if (!bundle) return c.json({ error: 'Order not found' }, 404);
  const { order, company } = bundle;

  // The payment must exist AND belong to this order — the ledger from
  // readDetail is already scoped to the order, so a lookup suffices.
  const payment = (order.payments ?? []).find((p: { id: string }) => p.id === paymentId);
  if (!payment) return c.json({ error: 'Payment not found on this order.' }, 404);

  const email = order.customer?.email;
  if (!email) return c.json({ error: 'This customer has no email address on file.' }, 400);
  if (!isEmailOn('receipt', { shop: company, order })) {
    return c.json({ error: emailOffMessage('receipt', order.order_number) }, 409);
  }

  const publicToken: string = order.public_token ?? crypto.randomUUID();
  const terms: string = order.terms_snapshot ?? company.terms_and_conditions ?? '';
  const viewUrl = `${c.env.APP_URL}/customer/${publicToken}`;

  // Server-authoritative money: both figures derive from the DB ledger.
  const paidToDate = sumPayments(order.payments);
  const balance = Math.round((Number(order.total) - paidToDate) * 100) / 100;

  try {
    await sendEmail(c.env, {
      kind: 'receipt',
      switches: { shop: company, order },
      to: email,
      subject: `Your payment receipt ${order.order_number} from ${company.company_name || 'Blinds Nisa'}`,
      html: buildReceiptEmailHtml({
        company: brandFromSettings(company),
        customerFirstName: greetingName(order.customer),
        orderNumber: order.order_number,
        paymentAmount: Number(payment.amount),
        paidOnText: formatDateLong(payment.paid_on),
        orderTotal: Number(order.total),
        paidToDate,
        balance,
        viewUrl,
        message,
      }),
    });
  } catch (e) {
    // Send failed → no DB writes at all (no stamp, no token, no log).
    return c.json({ error: e instanceof Error ? e.message : 'Email send failed' }, 502);
  }

  // Persist the token (and terms snapshot) if this order had never been
  // emailed; the lifecycle status is deliberately left unchanged.
  if (!order.public_token) {
    const { error } = await sb
      .from('orders')
      .update({ public_token: publicToken, terms_snapshot: terms })
      .eq('id', id);
    if (error) return c.json({ error: error.message }, 500);
  }

  const { error: stampError } = await sb
    .from('payments')
    .update({ receipt_sent_at: new Date().toISOString() })
    .eq('id', paymentId);
  if (stampError) return c.json({ error: stampError.message }, 500);

  await logOrderEvent(
    sb,
    id,
    `Receipt for $${Number(payment.amount).toFixed(2)} emailed to ${email}.`
  );

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/**
 * Emails (or re-emails) the warranty certificate for a fully paid order.
 *
 * The certificate normally goes out on its own the moment a payment
 * clears the balance — see `issueWarrantyIfPaid`, called from both the
 * payment route and the e-Transfer webhook. This endpoint exists for the
 * cases automation cannot cover: a send that failed, a customer whose
 * email address was added afterwards, a $0 order that never had a
 * payment to trigger on, and a customer who simply lost the email.
 *
 * Resending is always allowed (`force`), exactly like the per-payment
 * receipt: the stamp moves forward and the expiry dates do not, because
 * they are pinned to the snapshotted `warranty_starts_on`.
 *
 * Server-authoritative (§1): the body carries only an optional
 * consultant note. Every date and the paid-in-full test are computed in
 * the Worker from the order total and the payments ledger.
 *
 * 404 unknown order · 409 balance still outstanding, or the email is
 * turned off · 400 no customer email · 502 the email provider rejected the
 * send (nothing stamped).
 */
app.post('/:id/warranty', async (c) => {
  const parsed = sendMessageSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');

  const result = await issueWarrantyIfPaid(sb, c.env, id, {
    force: true,
    message: parsed.data.message,
  });

  if (result.status === 'failed') return c.json({ error: result.message }, 502);
  if (result.status === 'skipped') {
    if (result.reason === 'order_not_found') return c.json({ error: 'Order not found' }, 404);
    if (result.reason === 'no_email') {
      return c.json({ error: 'This customer has no email address on file.' }, 400);
    }
    if (result.reason === 'turned_off') return c.json({ error: result.message }, 409);
    return c.json(
      { error: 'This order still has an outstanding balance — the warranty is issued once it is paid in full.' },
      409
    );
  }

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/**
 * Streams the warranty certificate as a downloadable PDF — the staff
 * copy of exactly what the customer was emailed.
 *
 * No email is required and none is sent: nothing is delivered, so a
 * customer without an address on file can still have their certificate
 * printed or handed over. Coverage dates come from the snapshotted
 * `warranty_starts_on` when it exists, so a download after the send is
 * byte-for-byte the same document; before any send it previews from the
 * ledger's latest payment date.
 *
 * 404 unknown order · 409 balance still outstanding · 500 render failure.
 */
app.get('/:id/warranty-pdf', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const bundle = await loadOrderBundle(sb, id);
  if (!bundle) return c.json({ error: 'Order not found' }, 404);
  const { order, company } = bundle;

  const paid = sumPayments(order.payments);
  const balance = Math.round((Number(order.total) - paid) * 100) / 100;
  if (balance > 0.005) {
    return c.json(
      { error: 'This order still has an outstanding balance — the warranty is issued once it is paid in full.' },
      409
    );
  }

  const payDates: string[] = (order.payments ?? [])
    .map((p: { paid_on?: string | null }) => p.paid_on)
    .filter((d: unknown): d is string => typeof d === 'string');
  const startsOn: string =
    order.warranty_starts_on ??
    [...payDates].sort().pop() ??
    torontoDateISO();

  try {
    const pdf = await buildWarrantyPdf({
      order: { order_number: order.order_number, order_date: order.order_date },
      // A hidden item was never charged for, so nothing covers it.
      coverage: buildWarrantyCoverage(
        (order.line_items ?? []).filter((li: Record<string, any>) => !li.hidden),
        startsOn
      ),
      customer: order.customer,
      company: {
        company_name: company.company_name || 'Blinds Nisa',
        logo_url: company.logo_url,
        email: company.email,
        phone: company.phone,
        address: company.address,
      },
      issuedOn: torontoDateISO(),
      logo: await fetchLogo(company.logo_url),
    });
    // Re-slice into a plain ArrayBuffer — Hono's body type rejects
    // Uint8Array<ArrayBufferLike> views directly.
    const body = pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer;
    return c.body(body, 200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${order.order_number}-warranty.pdf"`,
    });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'PDF generation failed' }, 500);
  }
});

/**
 * Answers a customer's cancellation request (raised from the public page
 * at POST /public/estimate/:token/cancel-request).
 *
 * `accept: true` grants it — the request flag is cleared AND the
 * confirmation is reversed (awaiting_payment → sent, confirmed_at
 * nulled), exactly the transition `/unconfirm` performs. The same
 * precondition applies: refused once a payment exists, because a
 * confirmation can never be undone with money on the order. No email is
 * sent — the customer's page shows the estimate with its Confirm button
 * again, which is self-explanatory.
 *
 * `accept: false` denies it — the flag is cleared, the status is left
 * alone, and the customer IS emailed (the one outcome worth announcing,
 * since they asked for something and did not get it).
 *
 * Denial uses email-then-persist ordering (SECURITY INVARIANT): a Resend
 * failure returns 502 with the request still open, so staff can retry
 * rather than silently dropping a request the customer is waiting on.
 * The single exception is a customer with no email on file — there the
 * request is cleared without a send and the activity log records why,
 * because a missing address must never trap staff in a request they
 * cannot resolve. A turned-off email is treated the same way.
 *
 * 404 unknown order · 409 no open request · 409 accept refused once the
 * order has left awaiting_payment or a payment exists.
 */
app.post('/:id/cancel-request/resolve', async (c) => {
  const parsed = resolveCancelSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const { accept, message } = parsed.data;

  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const bundle = await loadOrderBundle(sb, id);
  if (!bundle) return c.json({ error: 'Order not found' }, 404);
  const { order, company } = bundle;

  if (!order.cancel_requested_at) {
    return c.json({ error: 'There is no cancellation request on this order.' }, 409);
  }

  const clearRequest = { cancel_requested_at: null, cancel_request_note: '' };

  if (accept) {
    // Granting the request means reversing the confirmation, so the
    // unconfirm preconditions apply unchanged.
    if (order.status !== 'awaiting_payment') {
      return c.json(
        { error: `Only an awaiting-payment order can be reversed (this one is ${order.status}).` },
        409
      );
    }
    if (sumPayments(order.payments) > 0) {
      return c.json(
        { error: 'A payment has been recorded — reverse or delete it before cancelling.' },
        409
      );
    }
    const { error } = await sb
      .from('orders')
      .update({ ...clearRequest, status: 'sent', ...CONFIRMATION_CLEARED })
      .eq('id', id)
      .eq('status', 'awaiting_payment');
    if (error) return c.json({ error: error.message }, 500);

    // Prices stay frozen — the order is back on `sent`, quoting the same
    // figures the customer already has. Same rule as `/unconfirm`.
    await logOrderEvent(sb, id, 'Cancellation request accepted — confirmation reversed.');
    const { data } = await readDetail(sb, id);
    if (data) data.amount_paid = sumPayments(data.payments);
    return c.json({ data });
  }

  // Denial: email first, persist second.
  const email = order.customer?.email;
  const emailOn = isEmailOn('cancellation_denied', { shop: company, order });
  if (email && emailOn) {
    const publicToken: string = order.public_token ?? crypto.randomUUID();
    const viewUrl = `${c.env.APP_URL}/customer/${publicToken}`;
    try {
      await sendEmail(c.env, {
        kind: 'cancellation_denied',
        switches: { shop: company, order },
        to: email,
        subject: `About your cancellation request — ${order.order_number}`,
        html: buildCancellationDeniedHtml({
          company: brandFromSettings(company),
          customerFirstName: greetingName(order.customer),
          orderNumber: order.order_number,
          total: Number(order.total),
          viewUrl,
          message,
        }),
      });
    } catch (e) {
      // Request stays open so staff can retry — never silently dropped.
      return c.json({ error: e instanceof Error ? e.message : 'Email send failed' }, 502);
    }
    // The link we just emailed must resolve, so persist a freshly
    // minted token (same reuse-or-mint rule as the send routes).
    if (!order.public_token) {
      const { error } = await sb
        .from('orders')
        .update({ public_token: publicToken })
        .eq('id', id);
      if (error) return c.json({ error: error.message }, 500);
    }
  }

  const { error } = await sb.from('orders').update(clearRequest).eq('id', id);
  if (error) return c.json({ error: error.message }, 500);

  await logOrderEvent(
    sb,
    id,
    !emailOn
      ? 'Cancellation request denied — customer not emailed, that email is turned off.'
      : email
        ? `Cancellation request denied — customer notified at ${email}.`
        : 'Cancellation request denied — customer has no email address on file.'
  );

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/**
 * Moves an awaiting-payment order into in_progress WITHOUT a payment.
 * (Recording the first payment also does this automatically; this is the
 * manual path when work starts before any money is collected.)
 */
app.post('/:id/in-progress', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const { data: existing } = await sb
    .from('orders')
    .select('id, status')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);
  if (existing.status !== 'awaiting_payment') {
    return c.json(
      { error: `Only an awaiting-payment order can be started (this one is ${existing.status}).` },
      409
    );
  }
  const { error } = await sb.from('orders').update({ status: 'in_progress' }).eq('id', id);
  if (error) return c.json({ error: error.message }, 500);

  await logOrderEvent(sb, id, 'Order moved to In Progress.');

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/** Marks an in-progress order as ready (goods ready to install). */
app.post('/:id/ready', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const { data: existing } = await sb
    .from('orders')
    .select('id, status')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);
  // Forward jump allowed from any confirmed stage before Ready
  // (awaiting_payment or in_progress) — intermediate steps may be skipped.
  if (existing.status !== 'awaiting_payment' && existing.status !== 'in_progress') {
    return c.json(
      { error: `A confirmed order is needed to mark it ready (this one is ${existing.status}).` },
      409
    );
  }
  const { error } = await sb.from('orders').update({ status: 'ready' }).eq('id', id);
  if (error) return c.json({ error: error.message }, 500);

  await logOrderEvent(sb, id, 'Order marked Ready.');

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/** Body for the cut-done toggle: the desired state. */
const cutDoneSchema = z.object({ done: z.boolean() }).strict();

/**
 * Toggles the order's workshop "cuts done" milestone (Manufacturer Copy
 * page). REVERSIBLE: `{ done: true }` stamps `cut_done_at = now()` (only
 * if not already set, so re-marking keeps the original date); `{ done:
 * false }` clears it back to null. Allowed only on a confirmed order (past
 * the estimate stage); this is a manufacturing milestone and does NOT
 * change the order's status. No-ops (already in the desired state) skip
 * the write + log but still return the current order.
 */
app.post('/:id/cut-done', async (c) => {
  const parsed = cutDoneSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: 'Body must be { done: boolean }.' }, 400);

  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const { data: existing } = await sb
    .from('orders')
    .select('id, status, cut_done_at')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);
  if (!isConfirmed(existing.status)) {
    return c.json(
      { error: `A confirmed order is needed to change the cut status (this one is ${existing.status}).` },
      409
    );
  }

  const isDone = Boolean(existing.cut_done_at);
  if (parsed.data.done !== isDone) {
    // Marking done stamps NOW; un-marking clears it. Re-marking an already
    // done order keeps its original date (the `!== isDone` guard skips it).
    const cut_done_at = parsed.data.done ? new Date().toISOString() : null;
    const { error } = await sb.from('orders').update({ cut_done_at }).eq('id', id);
    if (error) return c.json({ error: error.message }, 500);
    await logOrderEvent(sb, id, parsed.data.done ? 'Cuts marked done.' : 'Cut-done cleared.');
  }

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/** Marks a ready order installed — the terminal state (user action). */
app.post('/:id/installed', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const { data: existing } = await sb
    .from('orders')
    .select('id, status')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);
  // Forward jump allowed from any confirmed stage before Installed —
  // intermediate steps (in_progress / ready) may be skipped.
  if (!isConfirmed(existing.status) || existing.status === 'installed') {
    return c.json(
      { error: `A confirmed order is needed to mark it installed (this one is ${existing.status}).` },
      409
    );
  }
  // installed_at drives the post-installation review request cron.
  const { error } = await sb
    .from('orders')
    .update({ status: 'installed', installed_at: new Date().toISOString() })
    .eq('id', id);
  if (error) return c.json({ error: error.message }, 500);

  await logOrderEvent(sb, id, 'Order marked Installed.');

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/** Linear lifecycle order used to validate backward `revert` moves. */
const STAGE_ORDER = ['draft', 'sent', 'awaiting_payment', 'in_progress', 'ready', 'installed'];

/**
 * The payments staff agreed to take off when a confirmed order drops below
 * `awaiting_payment`. Without it such a move is refused while any is recorded.
 */
const removePaymentsSchema = z.array(z.string().uuid()).max(200).optional();

const revertSchema = z
  .object({
    to: z.enum(['draft', 'sent', 'awaiting_payment', 'in_progress', 'ready', 'installed']),
    remove_payments: removePaymentsSchema,
  })
  .strict();

/**
 * Reverts an order to an EARLIER lifecycle stage (manual override).
 * Only backward moves are allowed. Stage-dependent metadata is reset to
 * match the target: confirmed_at cleared below awaiting_payment, sent_at
 * cleared below sent, and the installation schedule cleared below ready.
 * Payments stay on the order down to awaiting_payment; below it they are
 * taken off, and only when the request names them (`takePaymentsOff`). An
 * `expired` order is treated as just past `sent`, so it can be reverted to
 * draft or sent (i.e. re-activated).
 */
app.post('/:id/revert', async (c) => {
  const parsed = revertSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const to = parsed.data.to;
  const id = c.req.param('id');
  const sb = createSupabaseAdmin(c.env);

  const { data: existing } = await sb
    .from('orders')
    .select('id, status')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);

  const curIdx =
    existing.status === 'expired' ? 2 : STAGE_ORDER.indexOf(existing.status);
  const toIdx = STAGE_ORDER.indexOf(to);
  if (curIdx < 0) return c.json({ error: `Cannot revert from ${existing.status}.` }, 409);
  if (toIdx >= curIdx) {
    return c.json({ error: 'Revert only moves an order to an earlier stage.' }, 409);
  }
  if (isConfirmed(existing.status) && toIdx < STAGE_ORDER.indexOf('awaiting_payment')) {
    const refusal = await takePaymentsOff(sb, id, parsed.data.remove_payments);
    if (refusal) return c.json(refusal.body, refusal.status);
  }

  const update: Record<string, unknown> = { status: to };
  if (toIdx < STAGE_ORDER.indexOf('awaiting_payment')) Object.assign(update, CONFIRMATION_CLEARED);
  if (toIdx < STAGE_ORDER.indexOf('sent')) update.sent_at = null;
  // Leaving `installed` un-marks the installation moment. The review
  // request stamp is deliberately kept: a customer who already got the
  // review email should not receive it again after a re-install.
  if (toIdx < STAGE_ORDER.indexOf('installed')) update.installed_at = null;

  const { error } = await sb.from('orders').update(update).eq('id', id);
  if (error) return c.json({ error: error.message }, 500);

  // Below `ready` the goods are no longer installable — drop the order's
  // installation appointment so no stale visit stays on the calendar.
  // The customer is NOT emailed: a stage move may be a correction.
  if (toIdx < STAGE_ORDER.indexOf('ready')) {
    await sb.from('appointments').delete().eq('order_id', id);
  }

  // Prices follow the same rule this route's stamps do (migration 39):
  // `draft` is the only stage where an item is live-priced, so a revert
  // all the way down releases the locks, and any other target freezes
  // whatever is not frozen yet — a manual jump can skip the emailed
  // send entirely, and no stage from `sent` up may be reached
  // live-priced.
  if (toIdx < STAGE_ORDER.indexOf('sent')) {
    await clearOrderPriceLocks(sb, id);
  } else {
    await freezeOrderPrices(sb, id);
    // `fill`: a stage change is not a send, so a stamp an earlier send
    // left is kept and the notices it feeds stay on screen.
    await stampSent(sb, id, 'fill', 'stage');
  }

  await logOrderEvent(sb, id, `Order reverted from ${existing.status} to ${to}.`);

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/**
 * Body for the manual status override: the stage to land on. Restricted
 * to the six timeline stages — `expired` is a derived state of a lapsed
 * estimate (the PUT expiry-revive path owns it) and is never a stage a
 * team member picks, though an expired order may be moved OUT of it.
 */
const statusSchema = z
  .object({
    to: z.enum(['draft', 'sent', 'awaiting_payment', 'in_progress', 'ready', 'installed']),
    remove_payments: removePaymentsSchema,
  })
  .strict();

/**
 * Builds the stage-timestamp patch that makes an order's metadata agree
 * with the stage it is being moved to, in EITHER direction.
 *
 * The target stage index decides everything: a stage at or before the
 * target counts as passed, so its stamp is filled in with `now()` when
 * missing (an existing stamp is kept — re-entering a stage must not
 * rewrite the moment it first happened); a stage after the target is
 * nulled. `review_requested_at` is deliberately absent: a customer who
 * already received the review email must not receive it again after a
 * re-install.
 */
function stageMetadataUpdate(
  to: string,
  existing: { sent_at: string | null; confirmed_at: string | null; installed_at: string | null }
): Record<string, string | null> {
  const toIdx = STAGE_ORDER.indexOf(to);
  const now = new Date().toISOString();
  const stampFor = (stage: string, current: string | null): string | null =>
    toIdx >= STAGE_ORDER.indexOf(stage) ? current ?? now : null;
  return {
    sent_at: stampFor('sent', existing.sent_at),
    confirmed_at: stampFor('awaiting_payment', existing.confirmed_at),
    installed_at: stampFor('installed', existing.installed_at),
  };
}

/**
 * Sets an order to ANY lifecycle stage — the team member's manual
 * override, used by the Progress timeline where every stage node is
 * clickable regardless of the current status.
 *
 * Unlike the semantic lifecycle routes (`/confirm`, `/ready`,
 * `/installed`, `/revert`) this one applies NO direction, editability, or
 * expiry guard: real jobs go backwards, skip stages, and start mid-way.
 * Those routes stay in place because they also serve the email, payment,
 * and customer-confirm flows, where their guards still matter.
 *
 * Side effects are limited to stage bookkeeping: timestamps are
 * reconciled by `stageMetadataUpdate`, and an installation appointment is
 * dropped when the order lands below `ready` (the goods are no longer
 * installable, and a stale visit must not sit on the calendar — the same
 * rule `/revert` applies). It NEVER emails the customer, and never
 * touches warranty state or `cut_done_at`. A confirmed order dropping below
 * `awaiting_payment` loses its payments, and only when the request names
 * them (`takePaymentsOff`), along with everything else tied to the
 * confirmation, an open cancellation request included (`CONFIRMATION_CLEARED`).
 *
 * 409 on a no-op (already in the target status) or when payments would be
 * lost that the request does not name (`payments_recorded`,
 * `payments_changed`), 404 on a missing order, 400 on any status outside
 * the six timeline stages.
 */
app.post('/:id/status', async (c) => {
  const parsed = statusSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const to = parsed.data.to;
  const id = c.req.param('id');
  const sb = createSupabaseAdmin(c.env);

  const { data: existing } = await sb
    .from('orders')
    .select('id, status, sent_at, confirmed_at, installed_at')
    .eq('id', id)
    .maybeSingle();
  if (!existing) return c.json({ error: 'Order not found' }, 404);
  if (existing.status === to) return c.json({ error: `Order is already ${to}.` }, 409);
  // Moving forward OUT of draft is gated; moving back to draft never is.
  if (STAGE_ORDER.indexOf(to) >= STAGE_ORDER.indexOf('sent')) {
    const refusal = await leaveDraftRefusal(sb, existing);
    if (refusal) return c.json(refusal, 400);
  }

  // Leaving draft hands the estimate over, so the terms freeze now, before
  // the revision below snapshots the order. An order already past draft is
  // left alone: attaching today's terms would claim it was shown them.
  if (existing.status === 'draft') {
    const termsError = await ensureTermsSnapshot(sb, id);
    if (termsError) return c.json({ error: termsError }, 500);
  }

  // Last, once nothing else can refuse the move: this one deletes.
  if (isConfirmed(existing.status) && STAGE_ORDER.indexOf(to) < STAGE_ORDER.indexOf('awaiting_payment')) {
    const refusal = await takePaymentsOff(sb, id, parsed.data.remove_payments);
    if (refusal) return c.json(refusal.body, refusal.status);
  }

  const stamps = stageMetadataUpdate(to, existing);
  const { error } = await sb
    .from('orders')
    .update({
      status: to,
      ...stamps,
      ...(stamps.confirmed_at === null ? CONFIRMATION_CLEARED : {}),
    })
    .eq('id', id);
  if (error) return c.json({ error: error.message }, 500);

  // Below `ready` the goods are no longer installable — drop the order's
  // installation appointment so no stale visit stays on the calendar.
  // The customer is NOT emailed: a stage move may be a correction.
  if (STAGE_ORDER.indexOf(to) < STAGE_ORDER.indexOf('ready')) {
    await sb.from('appointments').delete().eq('order_id', id);
  }

  // Prices follow the stage the same way the stamps above do (migration
  // 39): `draft` is the only stage where an item is live-priced, so
  // landing there releases the locks, and any other target freezes
  // whatever is not frozen yet — this route can jump straight past the
  // emailed send, and no stage from `sent` up may be reached
  // live-priced.
  if (STAGE_ORDER.indexOf(to) < STAGE_ORDER.indexOf('sent')) {
    await clearOrderPriceLocks(sb, id);
  } else {
    await freezeOrderPrices(sb, id);
    // `fill`, as in the revert route above: a manual stage change does
    // not re-quote the customer.
    await stampSent(sb, id, 'fill', 'stage');
  }

  await logOrderEvent(sb, id, `Status manually changed from ${existing.status} to ${to}.`);

  const { data } = await readDetail(sb, id);
  if (data) data.amount_paid = sumPayments(data.payments);
  return c.json({ data });
});

/**
 * Deletes an order and everything that belongs to it — line items,
 * activity log, recorded payments, customer change requests, the
 * installation appointment and every stage stamp — while leaving the
 * customer (and their estimate visits) and the e-Transfer inbox
 * standing. `lib/orderDelete.ts` owns the full contract, including
 * releasing applied e-Transfers back to the pending inbox so the money
 * they represent is not stranded on a record nothing points at.
 */
app.delete('/:id', async (c) => {
  const sb = createSupabaseAdmin(c.env);
  const id = c.req.param('id');
  const result = await deleteOrderCascade(sb, id);
  if (result.status === 'not_found') return c.json({ error: 'Order not found' }, 404);
  if (result.status === 'failed') return c.json({ error: result.message }, 500);
  return c.json({ data: { id } });
});

export default app;
