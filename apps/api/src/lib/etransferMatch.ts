// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Resolves an incoming e-Transfer to a specific order when possible.
 *
 * Two signals, tried in order:
 *   1. An explicit order number in the payment message (fast path).
 *   2. A confident customer-name + amount match: the sender carries the
 *      customer's first AND last name, and exactly one open order of the
 *      matching customers has an outstanding balance OR standard 50%
 *      deposit equal to the amount.
 *
 * Anything ambiguous (unknown sender, only one name in common, several
 * candidate orders, amount mismatch) returns null so the payment is parked for manual assignment.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

/** Confirmed statuses that still accept payments. */
const OPEN_STATUSES = ['awaiting_payment', 'in_progress', 'ready', 'installed'];

export interface OrderMatch {
  id: string;
  status: string;
  order_number: string;
}

/**
 * Pulls an order number out of free text, or null.
 *
 * Accepts the printed form ("T0408-126") and the two ways people retype it
 * on a phone: without the hyphen ("T0408126") or with a space instead
 * ("T0408 126"). The retyped forms must start with a real day initial and
 * stand alone, so a bank reference code is not read as an order. Always
 * returns the printed form.
 */
export function extractOrderNumber(text: string | undefined | null): string | null {
  if (!text) return null;
  const printed = text.match(/[A-Za-z]\d{4}-\d{2,4}/);
  if (printed) return printed[0].toUpperCase();
  const retyped = text.match(/\b([SMTWF]\d{4})\s?(\d{3,4})\b/i);
  return retyped ? `${retyped[1].toUpperCase()}-${retyped[2]}` : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
function approxEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.005;
}
function sumAmounts(rows: Array<{ amount: number | string }> | null | undefined): number {
  return (rows ?? []).reduce((acc, r) => acc + Number(r.amount), 0);
}

/** Sanitises a token for safe use inside a PostgREST or() filter value. */
function sanitizeToken(t: string): string {
  return t.replace(/[,.()%_*]/g, ' ').trim();
}

/** The lower-case words of a name, cleaned the way the sender's are. */
function nameWords(name: unknown): string[] {
  return sanitizeToken(String(name ?? '').toLowerCase()).split(/\s+/).filter(Boolean);
}

export async function resolveOrder(
  sb: SupabaseClient,
  amount: number,
  sender: string,
  reference: string
): Promise<OrderMatch | null> {
  // 1) Explicit order number in the message (or, rarely, the sender).
  const num = extractOrderNumber(reference) ?? extractOrderNumber(sender);
  if (num) {
    const { data } = await sb
      .from('orders')
      .select('id, status, order_number')
      .eq('order_number', num)
      .maybeSingle();
    if (data && OPEN_STATUSES.includes(data.status)) {
      return { id: data.id, status: data.status, order_number: data.order_number };
    }
  }

  // 2) Confident customer-name + amount match.
  const tokens = Array.from(
    new Set(sanitizeToken(sender).split(/\s+/).filter((t) => t.length >= 2))
  );
  if (tokens.length === 0) return null;

  const orFilter = tokens
    .map((t) => `first_name.ilike.%${t}%,last_name.ilike.%${t}%`)
    .join(',');
  const { data: customers } = await sb
    .from('customers')
    .select('id, first_name, last_name')
    .or(orFilter)
    .is('deleted_at', null)
    .limit(50);

  const senderWords = new Set(nameWords(sender));
  const matchedIds = (customers ?? [])
    .filter((cu) => {
      const first = nameWords(cu.first_name);
      const last = nameWords(cu.last_name);
      // Both names, in any order, middle names ignored. One name in common
      // is not enough: a stranger with the same first name and a round
      // amount would pay off somebody else's order. Those are assigned by
      // hand from the pending list.
      return first.length > 0 && last.length > 0 && [...first, ...last].every((w) => senderWords.has(w));
    })
    .map((cu) => cu.id);
  if (matchedIds.length === 0) return null;

  const { data: orders } = await sb
    .from('orders')
    .select('id, status, total, order_number, payments(amount)')
    .in('customer_id', matchedIds)
    .in('status', OPEN_STATUSES);

  const candidates = (orders ?? []).filter((o) => {
    const total = Number(o.total);
    const paid = sumAmounts(o.payments as Array<{ amount: number | string }>);
    const balance = round2(total - paid);
    const deposit = round2(total / 2);
    // A full-balance payment or the standard 50% deposit both count.
    return balance > 0 && (approxEqual(amount, balance) || approxEqual(amount, deposit));
  });

  if (candidates.length === 1) {
    const o = candidates[0];
    return { id: o.id, status: o.status, order_number: o.order_number };
  }
  return null; // 0 or >1 candidates → manual assignment
}
