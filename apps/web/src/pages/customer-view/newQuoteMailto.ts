// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * The link behind "Ask for a new quote" on an expired estimate.
 *
 * Opens the customer's own mail app with the estimate named, so the shop
 * knows which one to renew. Nothing is sent by the page itself.
 */

/**
 * @param email The shop's address from company settings.
 * @param orderNumber The expired estimate's number.
 * @returns A `mailto:` URL with subject and body filled in.
 */
export function newQuoteMailto(email: string, orderNumber: string): string {
  const subject = encodeURIComponent(`New quote for estimate ${orderNumber}`);
  const body = encodeURIComponent(
    `Hello,\n\nMy estimate ${orderNumber} has expired. Could you please send me a new quote?\n\nThank you.`
  );
  return `mailto:${email}?subject=${subject}&body=${body}`;
}
