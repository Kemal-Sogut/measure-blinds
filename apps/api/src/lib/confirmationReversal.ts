// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * What happens to the money when staff take a confirmation back, shared by
 * the two routes that move an order freely between stages: the Progress
 * timeline's `/status` and `/revert`.
 *
 * An estimate cannot hold payments: the order page hides them, an estimate
 * can expire, and confirming it again would not count them. So the move
 * takes them off the order. An e-Transfer goes back to the pending list and
 * remembers the order it came off (`etransfers.order_id`), which is how the
 * order page can offer it again. A payment typed in by hand has no list to
 * go back to; the activity log keeps its amount, date and note.
 *
 * Nothing is taken off unless the request names the payments staff were
 * shown. `/unconfirm` and an accepted cancellation request do not take
 * payments off: they still refuse while one is recorded.
 *
 * Limit: the ledger is read once, so a payment recorded while the move runs
 * is not taken off with the others.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { logOrderEvent } from './orderLog';
import { deletePaymentReleasingEtransfer } from './paymentDelete';
import { withdrawWarrantyIfOwing } from './warrantyWithdraw';

/**
 * Spread into every `orders` update that nulls `confirmed_at`, on every
 * route that does so.
 *
 * All of it describes ONE confirmation: the acceptance evidence (migration
 * 56), the version the customer accepted, and any request to cancel it.
 * Left behind, it would attach itself to a later confirmation: evidence
 * credited to the wrong event, and an old request that makes the next one
 * answer "we have already received your request".
 */
export const CONFIRMATION_CLEARED = {
  confirmed_at: null,
  terms_accepted_at: null,
  confirmed_ip: null,
  confirmed_user_agent: null,
  accepted_revision_id: null,
  cancel_requested_at: null,
  cancel_request_note: '',
} as const;

/** Why the move did not happen, ready to be returned as a JSON response. */
export interface ReversalRefusal {
  body: { error: string; code?: 'payments_recorded' | 'payments_changed' };
  status: 409 | 500;
}

/** The ledger columns the activity log needs. */
interface LedgerRow {
  id: string;
  amount: number | string;
  paid_on: string;
  note: string | null;
}

/** One payment's activity-log line; `sender` is null when it was entered by hand. */
function takenOffLine(p: LedgerRow, sender: string | null): string {
  const byHand = sender === null;
  const note = byHand && p.note?.trim() ? `, "${p.note.trim()}"` : '';
  const after = byHand
    ? 'It was entered by hand, so enter it again if the money is kept.'
    : `The e-Transfer from ${sender || 'an unknown sender'} is back in the pending list.`;
  return `Payment of $${Number(p.amount).toFixed(2)} (${p.paid_on}${note}) taken off: the order is no longer confirmed. ${after}`;
}

/**
 * Takes every payment off an order that is about to drop below
 * `awaiting_payment`. Call it before the status is written and stop when it
 * returns a refusal.
 *
 * An accepted id that is no longer on the ledger is ignored, so a request
 * that failed half way can simply be repeated.
 *
 * @param sb Service-role Supabase client.
 * @param orderId The order being moved.
 * @param accepted The payment ids staff agreed to lose, or undefined when
 *        they were not asked.
 * @returns `null` when the ledger is empty now; a 409 with nothing changed
 *          when a payment was not accepted; a 500 when a read or a removal
 *          failed. After a failed removal the payments already taken off
 *          stay off, and each has its log line.
 */
export async function takePaymentsOff(
  sb: SupabaseClient,
  orderId: string,
  accepted: readonly string[] | undefined
): Promise<ReversalRefusal | null> {
  const { data, error } = await sb.from('payments').select('id, amount, paid_on, note').eq('order_id', orderId);
  if (error) return { body: { error: error.message }, status: 500 };
  const payments = (data ?? []) as LedgerRow[];
  if (payments.length === 0) return null;

  if (!accepted) {
    return {
      body: {
        error:
          'A payment is recorded on this order, and moving it back would take the payment off. ' +
          'Reload the page and try again, or delete the payment first.',
        code: 'payments_recorded',
      },
      status: 409,
    };
  }
  if (payments.some((p) => !accepted.includes(p.id))) {
    return {
      body: {
        error: 'The payments on this order have changed. Check them, then move the order again.',
        code: 'payments_changed',
      },
      status: 409,
    };
  }

  const { data: links, error: linksError } = await sb
    .from('etransfers')
    .select('payment_id, sender')
    .in('payment_id', payments.map((p) => p.id));
  if (linksError) return { body: { error: linksError.message }, status: 500 };
  const senders = new Map(
    ((links ?? []) as Array<{ payment_id: string; sender: string | null }>).map((l) => [l.payment_id, l.sender ?? ''])
  );

  let failure: string | null = null;
  for (const p of payments) {
    const removed = await deletePaymentReleasingEtransfer(sb, orderId, p.id, { rememberOrder: true });
    if (removed.status === 'failed') {
      failure = removed.message;
      break;
    }
    await logOrderEvent(sb, orderId, takenOffLine(p, senders.get(p.id) ?? null));
  }
  // Also after a failure half way: a balance may be owed again already.
  await withdrawWarrantyIfOwing(sb, orderId);
  if (failure === null) return null;
  return {
    body: { error: `A payment could not be taken off, so the order was not moved (${failure}). Try again.` },
    status: 500,
  };
}
