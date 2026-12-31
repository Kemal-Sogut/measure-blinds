// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Amount helpers for the Record payment sheet: the one-tap amounts and the
 * overpayment warning.
 *
 * They only fill or comment on a field staff can type in. The amount sent
 * is whatever the field holds, and the Worker computes every balance from
 * its own ledger (AI_GUIDELINES §1).
 */

import { money } from './presentationMoney';

/** One button that fills the amount field. */
export interface PaymentShortcut {
  label: string;
  amount: number;
}

/** Rounds to the cent. */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * The amounts worth offering for an order, in display order.
 *
 * The deposit is half the total to the cent, the same rule as `depositDue`
 * in the Worker, less what is already paid; it is offered only until it is
 * covered. A settled order gets no buttons.
 */
export function paymentShortcuts(total: number, paid: number): PaymentShortcut[] {
  const balance = round2(total - paid);
  if (balance <= 0) return [];
  const deposit = round2(round2(total / 2) - paid);
  const full = { label: 'Full balance', amount: balance };
  return deposit > 0 ? [{ label: paid > 0 ? 'Rest of deposit' : '50% deposit', amount: deposit }, full] : [full];
}

/**
 * A warning when the typed amount is more than is owed, or null.
 *
 * It does not block: a customer can really send too much, and that money
 * has to be recordable.
 */
export function overpaymentWarning(typed: string, balance: number): string | null {
  const over = round2(Number(typed) - Math.max(0, balance));
  return Number.isFinite(over) && over > 0 ? `This is ${money(over)} more than the balance due.` : null;
}
