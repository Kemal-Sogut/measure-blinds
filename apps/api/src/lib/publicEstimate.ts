// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * The customer estimate/order payload — everything `CustomerView`
 * renders — as one builder with two callers:
 *
 *   - `GET /public/estimate/:token` (unauthenticated, capability token),
 *     which serves it for every status EXCEPT `draft`: a draft was never
 *     sent, and after "return to draft" it holds edits the customer has
 *     not been shown.
 *   - `GET /api/orders/preview/:token` (staff JWT), the "Customer View"
 *     preview, which may show a draft because previewing before sending
 *     is the point of that button.
 *
 * Both reading ONE builder is what keeps the preview honest: staff see
 * exactly the fields a customer would, built the same way. The token
 * loader and the small ledger helpers live here too, because the other
 * `/public/estimate/:token/*` routes in `routes/public.ts` share them and
 * route modules do not import from one another.
 *
 * PUBLIC-SAFETY (AI_GUIDELINES §2): the payload is assembled field by
 * field. Nothing here spreads an `orders`, `customers` or `payments`
 * row; the quote goes out only through `toPublicQuoteFields`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { toPublicQuoteFields } from './publicQuote';
import { resolveServedQuote } from './publicRevision';

/** UUID shape — every `:token` param is checked against it before touching the DB. */
export const PUBLIC_TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Loads an order (+items/customer/payments/change requests) by public
 * token, or null. Used by every `/public/estimate/:token*` route and by
 * the staff preview.
 *
 * The `payments(amount, paid_on)` embed lets the Worker compute
 * paid-to-date and the outstanding balance server-side AND render the
 * customer's own receipt history. Only those two columns are selected:
 * the row `id`, the internal `note`, and `receipt_sent_at` are staff
 * data and never reach the public payload (see `buildPublicEstimatePayload`).
 *
 * The `order_edit_requests` embed is the customer's OWN messages read
 * back to them, so every column of it is already theirs — the row is
 * whole-cloth customer input plus the staff resolution stamp. It rides
 * on this query rather than a second round-trip because every caller
 * that needs it already loads the order.
 *
 * The return type is left to supabase-js's inference from the select
 * literal, so callers keep typed `status` / `expiry_date` / embeds.
 */
export async function loadOrderByPublicToken(sb: SupabaseClient, token: string) {
  const { data } = await sb
    .from('orders')
    // One literal, deliberately long: supabase-js parses the select at
    // the TYPE level, and a concatenated string widens to `string`,
    // which collapses the whole row type to a parse error.
    .select('*, line_items(*), customer:customers(*), payments(amount, paid_on), order_edit_requests(id, message, created_at, resolved_at)')
    .eq('public_token', token)
    .order('position', { referencedTable: 'line_items' })
    .maybeSingle();
  return data;
}


/**
 * Sums a payments embed into paid-to-date. Mirrors `sumPayments` in
 * `routes/orders.ts`; kept separate because the public payload
 * deliberately shares no code path (and no shape) with the authenticated
 * order detail response — the staff preview reuses THIS one.
 */
export function sumPayments(payments: Array<{ amount: number | string }> | null | undefined): number {
  return (payments ?? []).reduce((acc, p) => acc + Number(p.amount), 0);
}

/**
 * The standard up-front deposit: half the order total, rounded to the
 * cent. This is the SAME 50% rule the incoming e-Transfer matcher uses
 * to recognise a deposit payment (`lib/etransferMatch.ts`) — the two
 * must agree, otherwise the figure quoted to the customer would not be
 * auto-matched when it arrives. Computed here rather than in the browser
 * so no money figure originates client-side (AI_GUIDELINES rule 1).
 */
export function depositDue(total: number | string): number {
  return Math.round((Number(total) / 2) * 100) / 100;
}

/** One receipt line on the customer's payment history. */
export interface PublicPayment {
  amount: number;
  paid_on: string;
}

/**
 * Reduces the payments embed to the receipt history the customer sees:
 * amount + date only, oldest-first so the list reads as a running
 * record. Supabase does not guarantee embed ordering, so sort here
 * rather than relying on insertion order.
 */
export function publicPayments(
  payments: Array<{ amount: number | string; paid_on: string }> | null | undefined
): PublicPayment[] {
  return (payments ?? [])
    .map((p) => ({ amount: Number(p.amount), paid_on: p.paid_on }))
    .sort((a, b) => a.paid_on.localeCompare(b.paid_on));
}


/** One change request as the customer's own page renders it. */
export interface PublicEditRequest {
  id: string;
  message: string;
  created_at: string;
  /** Set once staff amended the order and closed the request out. */
  resolved_at: string | null;
}

/**
 * Normalises the `order_edit_requests` embed for the customer payload.
 *
 * Sorted oldest-first so the list reads as a conversation in the order
 * it happened; Supabase does not guarantee embed ordering, so the sort
 * belongs here rather than being assumed from insertion order. Nothing
 * is stripped — every column is either the customer's own text or the
 * resolution stamp they are entitled to see.
 */
export function publicEditRequests(
  rows: Array<Record<string, unknown>> | null | undefined
): PublicEditRequest[] {
  return (rows ?? [])
    .map((r) => ({
      id: String(r.id),
      message: String(r.message ?? ''),
      created_at: String(r.created_at),
      resolved_at: (r.resolved_at as string | null) ?? null,
    }))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/**
 * Builds the full customer payload for an order.
 *
 * Money is computed here from the order's own rows, never accepted from
 * or trusted to the client (AI_GUIDELINES rule 1). The aggregates and the
 * amount/date of each receipt cross the wire; staff-only payment columns
 * do not.
 *
 * @param sb     Service-role client.
 * @param order  The row from {@link loadOrderByPublicToken}.
 * @param status The order's EFFECTIVE status (after defensive expiry);
 *               it decides whether the sent snapshot or the live order
 *               is served (`lib/publicRevision.ts`). The caller decides
 *               whether a `draft` may be served at all.
 * @returns `{ data }`, or `{ error }` when the revision history could
 *          not be read — callers answer 500 and never fall back to live
 *          data, which could publish unsent edits.
 */
export async function buildPublicEstimatePayload(
  sb: SupabaseClient,
  order: Record<string, any>,
  status: string
): Promise<{ data: Record<string, unknown> } | { error: string }> {
  const { data: company } = await sb
    .from('company_settings')
    .select(
      'company_name, logo_url, email, phone, address, hst_number, ' +
      'etransfer_email, etransfer_instructions'
    )
    .eq('id', 1)
    .single();

  const amountPaid = sumPayments(order.payments);

  // The customer-visible quote: the latest SENT revision while the estimate
  // waits on the customer, else the live order (lib/publicRevision.ts).
  const resolved = await resolveServedQuote(sb, order, status);
  if ('error' in resolved) return { error: resolved.error };
  const { quote, ...revisionFields } = resolved.served;

  return {
    data: {
      status,
      order_number: order.order_number,
      // Explicit pick (never a spread of a stored snapshot); hidden items are
      // already dropped and the staff/diff-only `uid` is stripped.
      ...toPublicQuoteFields(quote),
      ...revisionFields,
      amount_paid: amountPaid,
      // Both follow the SERVED total, so the page's money adds up to the
      // figures it is showing. Rounded to the cent: adding instalments in
      // floating point can leave a paid order owing a fraction of one.
      balance: Math.round((quote.total - amountPaid) * 100) / 100,
      // Quoted to the customer while the order sits in awaiting_payment;
      // always served so the page never has to derive money itself.
      deposit_due: depositDue(quote.total),
      payments: publicPayments(order.payments),
      confirmed_at: order.confirmed_at,
      cancel_requested_at: order.cancel_requested_at ?? null,
      // The customer's own change requests, read back so the page can
      // show that a message landed and whether staff have closed it.
      edit_requests: publicEditRequests(order.order_edit_requests),
      customer: {
        first_name: order.customer?.first_name ?? '',
        last_name: order.customer?.last_name ?? '',
        shipping_address_line1: order.customer?.shipping_address_line1 ?? '',
        shipping_address_line2: order.customer?.shipping_address_line2 ?? '',
        shipping_city: order.customer?.shipping_city ?? '',
        shipping_province: order.customer?.shipping_province ?? '',
        shipping_postal_code: order.customer?.shipping_postal_code ?? '',
      },
      company,
    },
  };
}
