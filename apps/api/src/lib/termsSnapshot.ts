// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Freezes the shop's terms onto an order the first time it leaves draft.
 *
 * The customer page shows `orders.terms_snapshot` and asks for acceptance
 * only when there is one. The emailed send wrote it; the routes that hand
 * an estimate over without an email did not, so a customer who was given a
 * copied link saw no terms and accepted none.
 *
 * Call it BEFORE `stampSent`: the sent revision is a snapshot of the order,
 * and while an estimate is `sent` the customer page serves that snapshot.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Writes the current shop terms to `orders.terms_snapshot` when the order
 * has none. An existing snapshot is never replaced, and blank shop terms
 * write nothing, so a later send can still pick them up.
 *
 * @param sb Service-role Supabase client.
 * @param orderId The order being handed to the customer.
 * @returns An error message, or `null` on success or when there was nothing to do.
 */
export async function ensureTermsSnapshot(sb: SupabaseClient, orderId: string): Promise<string | null> {
  const [order, company] = await Promise.all([
    sb.from('orders').select('terms_snapshot').eq('id', orderId).maybeSingle(),
    sb.from('company_settings').select('terms_and_conditions').eq('id', 1).maybeSingle(),
  ]);
  if (order.error) return order.error.message;
  if (company.error) return company.error.message;
  if (!order.data || order.data.terms_snapshot !== null) return null;
  const terms = String(company.data?.terms_and_conditions ?? '');
  if (!terms.trim()) return null;
  const { error } = await sb
    .from('orders')
    .update({ terms_snapshot: terms })
    .eq('id', orderId)
    .is('terms_snapshot', null);
  return error ? error.message : null;
}
