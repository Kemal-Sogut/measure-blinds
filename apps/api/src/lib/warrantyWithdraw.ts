// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Withdraws an order's warranty dates when it stops being paid in full.
 *
 * `issueWarrantyIfPaid` fixes the coverage start on the day the balance
 * clears and emails the certificate once. When the payment behind that is
 * deleted as a mistake, both stamps would stay: the real final payment
 * would then send nothing, and a resend would print the wrong start date.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { logOrderEvent } from './orderLog';

/** Half a cent: the "paid in full" tolerance `warrantyIssue.ts` uses. */
const PAID_EPSILON = 0.005;

/**
 * Clears `warranty_starts_on` and `warranty_sent_at` when a balance is owed,
 * and logs it. Does nothing when the order is still paid, or never had a
 * warranty. The next payment that settles the order issues a new one.
 *
 * Never throws: the payment is already deleted when this runs, so a failure
 * goes to the order's activity log instead of failing the request.
 */
export async function withdrawWarrantyIfOwing(sb: SupabaseClient, orderId: string): Promise<void> {
  try {
    const { data: order, error } = await sb
      .from('orders')
      .select('id, total, warranty_starts_on, warranty_sent_at, payments(amount)')
      .eq('id', orderId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!order || (!order.warranty_starts_on && !order.warranty_sent_at)) return;
    const paid = ((order.payments ?? []) as Array<{ amount: number | string }>).reduce(
      (sum, p) => sum + Number(p.amount),
      0
    );
    if (Number(order.total) - paid <= PAID_EPSILON) return;

    const { error: updateError } = await sb
      .from('orders')
      .update({ warranty_starts_on: null, warranty_sent_at: null })
      .eq('id', orderId);
    if (updateError) throw new Error(updateError.message);
    await logOrderEvent(
      sb,
      orderId,
      order.warranty_sent_at
        ? 'Warranty withdrawn: a balance is owed again. The certificate already emailed is out of date; a new one is sent when the balance clears.'
        : 'Warranty withdrawn: a balance is owed again.'
    );
  } catch (e) {
    await logOrderEvent(
      sb,
      orderId,
      `The warranty dates could not be cleared (${e instanceof Error ? e.message : 'unknown error'}). Check them before the final payment is recorded.`
    );
  }
}
