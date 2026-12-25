// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Telling a customer that a visit they were expecting will not happen.
 *
 * Removing an appointment used to be silent: the customer kept an email
 * that said "you're all set", their link turned into "Appointment not
 * found", and nothing told them not to wait at home. A visit is removed
 * through three doors — the appointment's own DELETE route, and an order
 * being moved back below `ready` by `/revert` or `/status` — so the
 * announcement lives here, in `lib/`, and all three call it.
 *
 * WHEN it is sent ({@link shouldAnnounceCancellation}): only for a visit
 * that is today or later, that the customer has been told about
 * (proposed, confirmed, or one they asked to change), and only to a live
 * customer with an email address. A past visit, a soft-deleted customer
 * and a customer with no email are skipped.
 *
 * ORDERING. The appointment route sends first and deletes only after the
 * send succeeds (AI_GUIDELINES §2, email-then-persist): a visit is not
 * removed while the customer still believes in it. The order routes call
 * {@link cancelOrderVisit}, which is best effort — a stage change must
 * not fail because an email bounced — and records a failed send on the
 * order's activity trail so staff can phone instead.
 *
 * This module holds its own template rather than adding to `email.ts`,
 * which is already past the 800-line guideline; it reuses that file's
 * exported shell and blocks, so the email looks like every other one.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  brandFromSettings,
  brandedShell,
  escapeHtml,
  finePrintHtml,
  headingHtml,
  introHtml,
  sendEmail,
  summaryCardHtml,
  type CompanyBrand,
} from './email';
import { greetingName } from './customerName';
import { scheduleWindow, torontoDateISO } from './timeText';

/** The appointment fields this module needs (a subset of `APPT_SELECT` rows). */
export interface CancellableVisit {
  kind: 'estimate' | 'installation';
  appointment_date: string;
  appointment_time: string;
  status: string;
  customer: Record<string, any> | null;
  order?: { order_number?: string | null } | null;
}

/** Statuses in which the customer has been told a time. */
const ANNOUNCED_STATUSES = ['proposed', 'confirmed', 'change_requested'];

/**
 * Whether removing this visit should email the customer.
 *
 * @param visit The appointment being removed.
 * @param today Today in Toronto, `YYYY-MM-DD`.
 */
export function shouldAnnounceCancellation(visit: CancellableVisit, today: string): boolean {
  const customer = visit.customer;
  if (!customer || customer.deleted_at) return false;
  if (typeof customer.email !== 'string' || customer.email.trim() === '') return false;
  if (!ANNOUNCED_STATUSES.includes(visit.status)) return false;
  return visit.appointment_date >= today;
}

/** Subject line; `dateText` is the long date from `scheduleWindow`. */
export function visitCancelledSubject(kind: CancellableVisit['kind'], dateText: string): string {
  const what = kind === 'installation' ? 'installation visit' : 'estimate appointment';
  return `Your ${what} on ${dateText} has been cancelled`;
}

/** Everything the cancellation email prints. */
export interface VisitCancelledInputs {
  company: CompanyBrand;
  customerFirstName: string;
  kind: CancellableVisit['kind'];
  /** Installations only. */
  orderNumber?: string;
  dateText: string;
  startText: string;
  endText: string;
}

/**
 * Builds the cancellation email. Every dynamic string is HTML-escaped.
 * Deliberately has no button: the appointment link no longer resolves,
 * so the only next step offered is a reply.
 */
export function buildVisitCancelledHtml(i: VisitCancelledInputs): string {
  const name = escapeHtml(i.customerFirstName);
  const company = escapeHtml(i.company.name);
  const what = i.kind === 'installation' ? 'installation visit' : 'estimate appointment';
  const rows: Array<[string, string]> = [];
  if (i.orderNumber) rows.push(['Order', escapeHtml(i.orderNumber)]);
  const body = `${headingHtml(`Your ${what} has been cancelled`)}
    ${introHtml(`Hi ${name} &mdash; we&#39;re sorry, but the ${what} below is no longer going ahead, so there&#39;s no need to be home for it. We&#39;ll be in touch to arrange a new time.`)}
    ${summaryCardHtml({
      eyebrow: 'Cancelled',
      headline: `${escapeHtml(i.dateText)} &middot; ${escapeHtml(i.startText)} &ndash; ${escapeHtml(i.endText)}`,
      rows,
    })}
    ${finePrintHtml(`Questions, or a time that suits you better? Just reply to this email &mdash; ${company} reads every one.`)}`;
  return brandedShell(i.company, body);
}

/** The bindings {@link announceVisitCancelled} needs. */
interface CancelEnv {
  RESEND_API_KEY: string;
  RESEND_FROM?: string;
  RESEND_REPLY_TO?: string;
}

/**
 * Emails the customer that the visit is cancelled, when that is called for.
 *
 * @returns `'sent'`, or `'not_needed'` when {@link shouldAnnounceCancellation} says no.
 * @throws When the company settings cannot be read or the email is
 *         rejected, so the appointment route can refuse to delete.
 */
export async function announceVisitCancelled(
  env: CancelEnv,
  sb: SupabaseClient,
  visit: CancellableVisit
): Promise<'sent' | 'not_needed'> {
  if (!shouldAnnounceCancellation(visit, torontoDateISO())) return 'not_needed';
  const { data: company } = await sb.from('company_settings').select('*').eq('id', 1).single();
  if (!company) throw new Error('Company settings not found');
  const win = scheduleWindow(visit.appointment_date, visit.appointment_time);
  const customer = visit.customer as Record<string, any>;
  await sendEmail(env, {
    to: customer.email,
    subject: visitCancelledSubject(visit.kind, win.dateText),
    html: buildVisitCancelledHtml({
      company: brandFromSettings(company),
      customerFirstName: greetingName(customer),
      kind: visit.kind,
      orderNumber: visit.order?.order_number ?? undefined,
      dateText: win.dateText,
      startText: win.startText,
      endText: win.endText,
    }),
  });
  return 'sent';
}

/**
 * Removes an order's installation visit because the order moved back
 * below `ready`, telling the customer first when that is called for.
 *
 * Best effort by design (see the module header): never throws. A failed
 * send is written to the order's activity trail and the visit is removed
 * regardless, because the goods are no longer installable either way.
 */
export async function cancelOrderVisit(env: CancelEnv, sb: SupabaseClient, orderId: string): Promise<void> {
  try {
    const { data } = await sb
      .from('appointments')
      .select('kind, appointment_date, appointment_time, status, customer:customers(*), order:orders(order_number)')
      .eq('order_id', orderId)
      .maybeSingle();
    if (data) {
      try {
        await announceVisitCancelled(env, sb, data as unknown as CancellableVisit);
      } catch (e) {
        await sb.from('order_logs').insert({
          order_id: orderId,
          message:
            'The installation visit was removed, but the customer could NOT be emailed about it ' +
            `(${e instanceof Error ? e.message : 'send failed'}) — please contact them.`,
        });
      }
    }
    await sb.from('appointments').delete().eq('order_id', orderId);
  } catch (e) {
    console.error(`cancelOrderVisit(${orderId}) failed:`, e);
  }
}
