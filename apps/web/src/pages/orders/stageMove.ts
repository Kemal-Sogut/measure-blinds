// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * What staff are told before a move on the order page's Progress timeline,
 * and which e-Transfers an earlier move left waiting.
 *
 * Pure, so the wording is testable; `OrderDetail.handleSetStatus` owns the
 * dialog and the request. The Worker decides what a move really does
 * (`POST /api/orders/:id/status`); this only describes it. The Worker
 * refuses to take off a payment the request does not name, so what is
 * listed here is what is lost.
 */

import type { ConfirmOptions } from '../../components/ui';
import { longDate } from '../../lib/longDate';
import { isConfirmedStatus } from '../../lib/orderStatus';
import type { Appointment, OrderStatus, Payment } from '../../types';
import { money } from './presentationMoney';

/** Stages that keep an installation visit; a move to any other removes it. */
const KEEPS_VISIT: readonly OrderStatus[] = ['ready', 'installed'];

/**
 * The date of the visit this move would remove, or null when it removes none.
 *
 * @param visit The order's installation visit, if one is booked.
 * @param to The stage being moved to.
 */
export function visitRemovedByMove(
  visit: Pick<Appointment, 'appointment_date'> | null | undefined,
  to: OrderStatus
): string | null {
  return visit && !KEEPS_VISIT.includes(to) ? visit.appointment_date : null;
}

/** The facts {@link stageMovePrompt} words. */
export interface StageMove {
  /** Display name of the target stage. */
  label: string;
  backward: boolean;
  /** Drops a confirmed order below Awaiting Payment. */
  reversesConfirmation: boolean;
  /** Takes an unconfirmed order to Awaiting Payment or later. */
  confirmsOrder: boolean;
  /** From {@link visitRemovedByMove}. */
  removedVisitDate: string | null;
  /** The order's payments when the move takes them off, otherwise empty. */
  removedPayments: readonly Pick<Payment, 'amount' | 'paid_on' | 'note' | 'etransfers'>[];
}

/** One bullet: the payment, and where the money can be found afterwards. */
function paymentLine(p: StageMove['removedPayments'][number]): string {
  const transfer = p.etransfers?.[0];
  if (transfer) {
    const sender = transfer.sender.trim() || 'an unknown sender';
    return `• ${money(p.amount)} e-Transfer from ${sender}, ${longDate(p.paid_on)}. Goes back to the pending list.`;
  }
  const note = p.note.trim() ? `, "${p.note.trim()}"` : '';
  return (
    `• ${money(p.amount)} entered by hand, ${longDate(p.paid_on)}${note}. ` +
    'Not in the pending list: enter it again if you keep the money.'
  );
}

/**
 * Builds the confirmation dialog for one stage move. The message holds line
 * breaks when payments are listed; show it with `whitespace-pre-line`.
 */
export function stageMovePrompt(m: StageMove): ConfirmOptions {
  const visit = m.removedVisitDate
    ? ` The installation visit on ${longDate(m.removedVisitDate)} is removed and the customer is not emailed. ` +
      'To tell them, cancel here and remove the visit under Appointments first.'
    : '';
  const count = m.removedPayments.length;
  const payments = count
    ? `\n\nThese come off the order, and the customer is not emailed:\n${m.removedPayments.map(paymentLine).join('\n')}`
    : '';
  const message =
    (m.backward
      ? `The order moves back to "${m.label}". Later-stage progress is cleared.`
      : `The order moves to "${m.label}".`) +
    visit +
    payments;
  const tone = m.backward ? 'danger' : 'primary';
  if (m.reversesConfirmation && count) {
    return {
      title: `Reverse the confirmation and take off ${count} payment${count === 1 ? '' : 's'}?`,
      message,
      confirmLabel: 'Take off and move back',
      tone,
    };
  }
  if (m.reversesConfirmation) {
    return { title: 'Reverse the confirmation?', message, confirmLabel: 'Reverse confirmation', tone };
  }
  if (m.confirmsOrder) return { title: 'Confirm this order?', message, confirmLabel: 'Confirm order', tone };
  if (m.backward) return { title: `Move back to "${m.label}"?`, message, confirmLabel: 'Move back', tone };
  return { title: `Move to "${m.label}"?`, message, confirmLabel: 'Move', tone };
}

/**
 * The pending e-Transfers an earlier move took off this order. Only for a
 * confirmed order: before that the Worker accepts no payment, so there is
 * nothing staff could do with them.
 */
export function transfersReturnedFrom<T extends { order_id: string | null }>(
  pending: readonly T[] | undefined,
  orderId: string | undefined,
  status: OrderStatus
): T[] {
  if (!orderId || !isConfirmedStatus(status)) return [];
  return (pending ?? []).filter((t) => t.order_id === orderId);
}
