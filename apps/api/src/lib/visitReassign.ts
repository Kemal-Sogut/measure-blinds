// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Keeps an order's installation visit with the order when the order is
 * given to another customer.
 *
 * `appointments.customer_id` is its own column, so changing the customer on
 * an order used to leave the visit, its calendar entry and its day-before
 * reminder with the previous customer.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { logOrderEvent } from './orderLog';

/**
 * Moves the order's visit to `customerId` and logs it on the order.
 *
 * The visit gets a new public token, for the same reason the order does:
 * the link the previous customer holds must stop working. Its date, time
 * and status are kept, and the reminder stamp is cleared so the new
 * customer gets theirs. Nobody is emailed; the log line tells staff how to
 * send the details.
 *
 * Runs after the order is saved and never throws: a failure is written to
 * the order's activity log, because the save itself already happened.
 */
export async function moveVisitToCustomer(
  sb: SupabaseClient,
  orderId: string,
  customerId: string
): Promise<void> {
  const { data, error } = await sb
    .from('appointments')
    .update({ customer_id: customerId, public_token: crypto.randomUUID(), reminder_sent_at: null })
    .eq('order_id', orderId)
    .select('id, appointment_date');
  if (error) {
    await logOrderEvent(
      sb,
      orderId,
      `The installation visit is still under the previous customer (${error.message}). Remove it and propose it again.`
    );
    return;
  }
  const visit = (data ?? [])[0] as { appointment_date: string } | undefined;
  if (!visit) return;
  await logOrderEvent(
    sb,
    orderId,
    `Installation visit on ${visit.appointment_date} moved to the new customer. No email was sent: ` +
      're-propose the visit to send them the details.'
  );
}
