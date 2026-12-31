// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * The on/off switches for every email the app sends, as the settings pages
 * show them: Settings → Order Emails (shop default) and the Emails section
 * of an order (that order's exceptions).
 *
 * TWIN of `apps/api/src/lib/emailSwitches.ts`, which decides before every
 * send. This copy only shows and edits; both test suites pin the same list
 * of kinds, so an email added on one side alone fails a test.
 */

/** Stored switches: email to on/off. An email that is missing has no opinion. */
export type EmailSwitches = Partial<Record<EmailKind, boolean>>;

/** One email as the pages list it. */
interface EmailInfo {
  label: string;
  /** When it goes out, and what is worth knowing before turning it off. */
  when: string;
  /** Whether it belongs to one order and so can be switched there. */
  perOrder: boolean;
}

/** Every email, keyed like the Worker's list. */
export const EMAIL_KINDS = {
  estimate: { label: 'Estimate', when: 'When you press Send on an estimate, new or updated.', perOrder: true },
  invoice: { label: 'Invoice', when: 'When you press Send on a confirmed order.', perOrder: true },
  receipt: { label: 'Payment receipt', when: 'When you press Send receipt on a payment.', perOrder: true },
  warranty: { label: 'Warranty certificate', when: 'By itself when the balance is paid, or when you press Send warranty. Download still works while off.', perOrder: true },
  cancellation_denied: { label: 'Cancellation denied', when: 'When you deny a customer’s cancellation request.', perOrder: true },
  review_request: { label: 'Review request', when: 'By itself 2 days after the installation, if a Google review link is set.', perOrder: true },
  install_proposal: { label: 'Installation time', when: 'When you propose or change the time. While off, the customer gets no link to confirm it, so confirm it with them yourself.', perOrder: true },
  install_reminder: { label: 'Installation reminder', when: 'By itself the day before a confirmed installation.', perOrder: true },
  install_cancelled: { label: 'Installation cancelled', when: 'When you remove an upcoming installation.', perOrder: true },
  visit_booked: { label: 'Estimate visit booked', when: 'When you book or move an estimate visit.', perOrder: false },
  visit_reminder: { label: 'Estimate visit reminder', when: 'By itself the day before the visit.', perOrder: false },
  visit_cancelled: { label: 'Estimate visit cancelled', when: 'When you remove an upcoming estimate visit.', perOrder: false },
  lead_proposal: { label: 'Website lead: proposed visit', when: 'When you propose a visit to a website lead. While off, the lead gets no link to confirm it.', perOrder: false },
  staff_confirmed: { label: 'Estimate confirmed', when: 'When a customer confirms an estimate.', perOrder: true },
  staff_cancellation: { label: 'Cancellation request', when: 'When a customer asks to cancel, or takes it back.', perOrder: true },
  staff_install_answer: { label: 'Installation answer', when: 'When a customer confirms the installation or asks for another time.', perOrder: true },
  staff_visit_answer: { label: 'Estimate visit answer', when: 'When a customer confirms a visit or asks for another time.', perOrder: false },
  staff_lead: { label: 'New website lead', when: 'When someone sends the Free Estimate form.', perOrder: false },
} as const satisfies Record<string, EmailInfo>;

/** The name of one email, as stored in the switches. */
export type EmailKind = keyof typeof EMAIL_KINDS;

/** The headings both pages use, in order. */
export const EMAIL_GROUPS: ReadonlyArray<{ title: string; subtitle: string; kinds: readonly EmailKind[] }> = [
  {
    title: 'Estimates and orders',
    subtitle: 'To the customer',
    kinds: ['estimate', 'invoice', 'receipt', 'warranty', 'cancellation_denied', 'review_request'],
  },
  {
    title: 'Installation',
    subtitle: 'To the customer',
    kinds: ['install_proposal', 'install_reminder', 'install_cancelled'],
  },
  {
    title: 'Estimate visits',
    subtitle: 'To the customer or website lead',
    kinds: ['visit_booked', 'visit_reminder', 'visit_cancelled', 'lead_proposal'],
  },
  {
    title: 'Notices to the shop',
    subtitle: 'To the email in Company Info',
    kinds: ['staff_confirmed', 'staff_cancellation', 'staff_install_answer', 'staff_visit_answer', 'staff_lead'],
  },
];

/** What an order can say about one email. */
export type OrderChoice = 'shop' | 'on' | 'off';

/** Whether an email will be sent: the order's answer, else the shop's, else yes. */
export function isEmailOn(kind: EmailKind, shop: EmailSwitches | undefined, order?: EmailSwitches): boolean {
  return order?.[kind] ?? shop?.[kind] ?? true;
}

/** The shop's switches with one email turned on or off. On is stored as nothing, the default. */
export function withShopSwitch(shop: EmailSwitches | undefined, kind: EmailKind, on: boolean): EmailSwitches {
  const next = { ...shop };
  if (on) delete next[kind];
  else next[kind] = false;
  return next;
}

/** What the order says about one email today. */
export function orderChoice(order: EmailSwitches | undefined, kind: EmailKind): OrderChoice {
  const own = order?.[kind];
  return own === undefined ? 'shop' : own ? 'on' : 'off';
}

/** The order's exceptions with one choice changed; "shop" removes the exception. */
export function withOrderChoice(
  order: EmailSwitches | undefined,
  kind: EmailKind,
  choice: OrderChoice
): EmailSwitches {
  const next = { ...order };
  if (choice === 'shop') delete next[kind];
  else next[kind] = choice === 'on';
  return next;
}
