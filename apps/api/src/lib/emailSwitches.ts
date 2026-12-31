// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * The on/off switch behind every email the app can send.
 *
 * Two JSON columns decide (migration 61): `company_settings.email_switches`
 * is the shop default and `orders.email_switches` holds one order's
 * exceptions. The order wins, then the shop, and a kind neither mentions
 * is ON, so a new kind works before anyone has seen its switch.
 *
 * `sendEmail` (`lib/email.ts`) asks {@link isEmailOn} before every send and
 * requires a kind, so an email without a switch does not compile. Senders
 * that must refuse or skip work earlier ask it themselves as well.
 *
 * TWIN of `apps/web/src/lib/emailSwitches.ts`, which adds the wording the
 * settings pages show. Both test suites pin the same list of kinds.
 */

import { z } from 'zod';

/**
 * Every email, with the name staff know it by. `perOrder` marks those that
 * belong to one order and can be switched there; the rest have no order.
 */
export const EMAIL_KINDS = {
  estimate: { label: 'Estimate', perOrder: true },
  invoice: { label: 'Invoice', perOrder: true },
  receipt: { label: 'Payment receipt', perOrder: true },
  warranty: { label: 'Warranty certificate', perOrder: true },
  cancellation_denied: { label: 'Cancellation denied', perOrder: true },
  install_proposal: { label: 'Installation time', perOrder: true },
  install_reminder: { label: 'Installation reminder', perOrder: true },
  install_cancelled: { label: 'Installation cancelled', perOrder: true },
  review_request: { label: 'Review request', perOrder: true },
  visit_booked: { label: 'Estimate visit booked', perOrder: false },
  visit_reminder: { label: 'Estimate visit reminder', perOrder: false },
  visit_cancelled: { label: 'Estimate visit cancelled', perOrder: false },
  lead_proposal: { label: 'Website lead: proposed visit', perOrder: false },
  staff_confirmed: { label: 'Shop notice: estimate confirmed', perOrder: true },
  staff_cancellation: { label: 'Shop notice: cancellation request', perOrder: true },
  staff_install_answer: { label: 'Shop notice: installation answer', perOrder: true },
  staff_visit_answer: { label: 'Shop notice: estimate visit answer', perOrder: false },
  staff_lead: { label: 'Shop notice: new website lead', perOrder: false },
} as const;

/** The name of one email, as stored in the switches. */
export type EmailKind = keyof typeof EMAIL_KINDS;

/** Kind to on/off. A missing kind has no opinion. */
export type EmailSwitches = Partial<Record<EmailKind, boolean>>;

/** Any row that carries switches; a select that forgets the column does not type-check. */
type SwitchRow = { email_switches?: unknown } | null | undefined;

/** The rows an email's switch is read from. `order` only when there is one. */
export interface EmailSwitchSources {
  shop: SwitchRow;
  order?: SwitchRow;
}

const ALL = Object.keys(EMAIL_KINDS) as [EmailKind, ...EmailKind[]];
const PER_ORDER = ALL.filter((k) => EMAIL_KINDS[k].perOrder) as [EmailKind, ...EmailKind[]];

/** Validates the shop's switches; an unknown kind is refused. */
export const shopSwitchesSchema = z.record(z.enum(ALL), z.boolean());

/** Validates one order's exceptions; only kinds that belong to an order. */
export const orderSwitchesSchema = z.record(z.enum(PER_ORDER), z.boolean());

/** One row's answer for a kind, or undefined when it has none. */
function answer(row: SwitchRow, kind: EmailKind): boolean | undefined {
  const value = (row?.email_switches as Record<string, unknown> | null | undefined)?.[kind];
  return typeof value === 'boolean' ? value : undefined;
}

/** Whether this email may be sent: the order's answer, else the shop's, else yes. */
export function isEmailOn(kind: EmailKind, from: EmailSwitchSources): boolean {
  return answer(from.order, kind) ?? answer(from.shop, kind) ?? true;
}

/** What staff read when a button whose only job is this email is refused. */
export function emailOffMessage(kind: EmailKind, orderNumber: string): string {
  return (
    `The "${EMAIL_KINDS[kind].label}" email is turned off for ${orderNumber}, so nothing was sent. ` +
    'Turn it on under Emails on the order page.'
  );
}

/**
 * Describes a change to an order's exceptions for its activity log, e.g.
 * `Emails for this order changed: Warranty certificate off; Invoice follows the shop.`
 *
 * @returns The line, or null when nothing changed.
 */
export function describeSwitchChange(before: unknown, after: EmailSwitches): string | null {
  const parts = PER_ORDER.flatMap((kind) => {
    const now = after[kind];
    if (now === answer({ email_switches: before }, kind)) return [];
    return [`${EMAIL_KINDS[kind].label} ${now === undefined ? 'follows the shop' : now ? 'on' : 'off'}`];
  });
  return parts.length > 0 ? `Emails for this order changed: ${parts.join('; ')}.` : null;
}
