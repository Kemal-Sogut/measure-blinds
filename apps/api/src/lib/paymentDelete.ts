// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Payment deletion — removes one ledger row and hands any e-Transfer
 * behind it back to the pending inbox.
 *
 * `etransfers.payment_id` is `ON DELETE SET NULL`, so the moment the
 * payment row goes the transfer loses its only link to it. The transfer
 * is therefore released to `pending` BEFORE the delete, found by
 * `payment_id` while that link still exists. The same discipline as
 * `lib/orderDelete.ts`, which does it for a whole order.
 *
 * Failure handling is fail-closed in both directions:
 *   - if the transfers cannot be looked up or released, the payment is
 *     NOT deleted (it would otherwise vanish while its transfer stays
 *     `applied` against nothing);
 *   - if the delete itself fails, the transfers this call released are
 *     re-applied to the payment, so it does not stay in the ledger while
 *     the same money sits in the pending inbox.
 *
 * Limits: the release, the delete and the restore are separate writes,
 * not one transaction. Between the release and the delete (or the
 * restore) the transfer is listed as pending while its payment still
 * exists. The restore is guarded on `status = pending`, so it never takes
 * back a transfer that was handled in that window; when it cannot put
 * every released transfer back (an error, or fewer rows updated than were
 * released) an activity-trail line names the transfers staff must check.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { logOrderEvent } from './orderLog';

/** Outcome of {@link deletePaymentReleasingEtransfer}. */
export type PaymentDeleteResult =
  | { status: 'deleted' }
  | { status: 'failed'; message: string };

/** The ids of the rows a select or `update().select('id')` returned. */
function rowIds(data: unknown): string[] {
  return ((data ?? []) as Array<{ id: string }>).map((r) => r.id);
}

/**
 * Deletes one payment, releasing its linked e-Transfer(s) first.
 *
 * @param sb Service-role Supabase client
 * @param orderId The order the payment belongs to (already verified by
 *        the caller); used to restore the link and to log
 * @param paymentId The payment to delete
 * @param options `rememberOrder` leaves `order_id` on the released
 *        transfer, so the order page can offer it again
 *        (`lib/confirmationReversal.ts`). It is only a hint: the transfer is
 *        `pending` and can be applied to any order.
 * @returns `failed` with a database message when the lookup, the release
 *          or the delete is rejected (the payment is untouched, or the
 *          released transfers are re-applied, or the order's activity
 *          trail says which could not be), `deleted` otherwise
 */
export async function deletePaymentReleasingEtransfer(
  sb: SupabaseClient,
  orderId: string,
  paymentId: string,
  options: { rememberOrder?: boolean } = {}
): Promise<PaymentDeleteResult> {
  const { data, error: selError } = await sb
    .from('etransfers')
    .select('id')
    .eq('payment_id', paymentId);
  if (selError) return { status: 'failed', message: selError.message };
  const ids = rowIds(data);

  let released: string[] = [];
  if (ids.length > 0) {
    const { data: releasedRows, error: relError } = await sb
      .from('etransfers')
      .update({ status: 'pending', order_id: options.rememberOrder ? orderId : null, payment_id: null })
      .in('id', ids)
      .eq('status', 'applied')
      .select('id');
    if (relError) return { status: 'failed', message: relError.message };
    released = rowIds(releasedRows);
  }

  const { error: delError } = await sb.from('payments').delete().eq('id', paymentId);
  if (!delError) return { status: 'deleted' };

  if (released.length > 0) {
    const { data: restoredRows, error: restoreError } = await sb
      .from('etransfers')
      .update({ status: 'applied', order_id: orderId, payment_id: paymentId })
      .in('id', released)
      .eq('status', 'pending')
      .select('id');
    if (restoreError) {
      await logOrderEvent(
        sb,
        orderId,
        `Payment delete failed and its e-Transfer link could not be restored (e-Transfer ${released.join(', ')}): ${restoreError.message}. Check the pending inbox.`
      );
    } else {
      const restored = rowIds(restoredRows);
      const missing = released.filter((id) => !restored.includes(id));
      if (missing.length > 0) {
        await logOrderEvent(
          sb,
          orderId,
          `Payment delete failed and e-Transfer ${missing.join(', ')} could not be re-applied to it: it changed while the delete was attempted. Check the pending inbox and this order's payments.`
        );
      }
    }
  }
  return { status: 'failed', message: delError.message };
}
