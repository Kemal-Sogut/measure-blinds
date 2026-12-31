// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Pure presentation rules for one Alerts-feed row: its heading, its
 * sentence, and where (if anywhere) tapping it goes.
 *
 * Kept out of `NotificationsPage.tsx` for two reasons: a module that
 * exports components alone keeps its React Fast Refresh boundary, and
 * this workspace's vitest runs in node without a DOM, so the wording and
 * the link rule are only testable as plain functions
 * (`notificationText.test.ts`).
 *
 * The API stores snapshots, not sentences (migration 43), so any wording
 * change here applies to old alerts as well as new ones.
 */

import type { AppNotification, NotificationKind } from '../../types';
import { money } from '../orders/presentationMoney';

/** Short heading per kind, shown in bold on the row. */
export const NOTIFICATION_TITLES: Record<NotificationKind, string> = {
  edit_request: 'Edit requested',
  order_confirmed: 'Order confirmed',
  etransfer_received: 'New e-Transfer payment',
  email_received: 'New email',
  lead_received: 'New website lead',
  cancel_requested: 'Cancellation requested',
  cancel_withdrawn: 'Cancellation withdrawn',
};

/**
 * The one-line description under the heading. Every snapshot field may
 * be blank (a customer created from a phone number alone, an e-Transfer
 * with no sender and no matching order), so each sentence degrades to a
 * generic subject rather than printing a dangling space or "for ".
 */
export function notificationDetail(n: AppNotification): string {
  const who = n.customer_name.trim();
  const order = n.order_number.trim();
  switch (n.kind) {
    case 'edit_request':
      return `${who || 'The customer'} asked for changes to ${order || 'their estimate'}.`;
    case 'order_confirmed':
      return `${who || 'The customer'} confirmed ${order || 'their estimate'}.`;
    case 'cancel_requested':
      return `${who || 'The customer'} asked to cancel ${order || 'their order'}.`;
    case 'cancel_withdrawn':
      return `${who || 'The customer'} no longer wants to cancel ${order || 'their order'}.`;
    case 'etransfer_received': {
      const from = who ? ` from ${who}` : '';
      // A transfer the webhook matched but held back (the order may
      // already have this money, entered by hand) carries its reason in
      // `subject` and no order number; any other alert leaves `subject`
      // blank and says where the money went.
      const held = n.subject.trim();
      const where = held || (order ? `applied to ${order}` : 'waiting to be assigned to an order');
      return `${money(n.amount)}${from} — ${where}.`;
    }
    case 'email_received':
      return `${who || 'Someone'}: ${n.subject.trim() || '(no subject)'}`;
    case 'lead_received': {
      const city = n.subject.trim();
      return `${who || 'Someone'}${city ? ` in ${city}` : ''} asked for a free estimate.`;
    }
  }
}

/**
 * Where tapping the row navigates: the linked order page for the order
 * events, the Inbox conversation for a received email, the Leads
 * page for a website lead, and `null`
 * for e-Transfer alerts, which are deliberately not clickable (an
 * unmatched transfer has no order, and a matched one is already recorded
 * on it). An alert whose order or conversation was deleted never reaches
 * the client — the FK cascades remove it.
 */
export function notificationHref(n: AppNotification): string | null {
  if (n.kind === 'email_received') return n.email_thread_id ? `/inbox/${n.email_thread_id}` : null;
  if (n.kind === 'lead_received') return '/leads';
  if (n.kind === 'etransfer_received' || !n.order_id) return null;
  return `/orders/${n.order_id}`;
}
