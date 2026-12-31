// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * The balance line under an order's total in a list. `amount_paid` is the
 * Worker's sum of the ledger; an order with none sent gets no line rather
 * than a guessed one.
 */

import type { Order } from '../../types';
import { money } from './presentationMoney';

/** "Balance $600.00", "Paid" once nothing is owed, or null when unknown. */
export function orderBalanceLabel(order: Pick<Order, 'total' | 'amount_paid'>): string | null {
  if (order.amount_paid === undefined) return null;
  const balance = Math.round((Number(order.total) - Number(order.amount_paid)) * 100) / 100;
  return balance > 0 ? `Balance ${money(balance)}` : 'Paid';
}
