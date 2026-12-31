// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Wording for the review step a customer sees before a confirmation is
 * sent (`CustomerView.handleConfirm`).
 *
 * Confirming places a binding order, and it used to take one tap on a
 * bar fixed to the bottom of the screen — easy to do by accident while
 * scrolling. The step restates what is being agreed to in one sentence.
 * Both figures are the SERVER's (`total`, `deposit_due` from the public
 * payload); nothing is calculated here (AI_GUIDELINES §1). Amounts use
 * the same `money` formatter as the rest of the page.
 */

import { money } from '../orders/presentationMoney';

/**
 * @param total      The estimate total the page is showing.
 * @param depositDue The server-quoted deposit, or `undefined` when the
 *                   payload came from a Worker that predates it.
 * @returns One or two plain sentences for the confirm dialog's message.
 */
export function confirmSummary(total: number, depositDue: number | undefined): string {
  const order = `You are placing an order for ${money(total)} (HST included).`;
  return depositDue === undefined ? order : `${order} A deposit of ${money(depositDue)} starts production.`;
}
