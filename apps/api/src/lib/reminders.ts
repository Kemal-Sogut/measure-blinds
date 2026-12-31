// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Daily scheduled email jobs, run by the 10 AM (Toronto) cron trigger:
 *
 *   1. Visit reminders — every CONFIRMED appointment (estimate visit or
 *      installation) happening tomorrow (Toronto calendar) gets its
 *      day-before reminder once; `appointments.reminder_sent_at` is the
 *      dedup stamp, cleared whenever a new time is proposed. A visit whose
 *      order is already installed is skipped: the work is done.
 *   2. Review requests — orders marked installed 2 to 14 days ago (Toronto
 *      calendar date of installed_at) get the Google-review email. A
 *      customer is asked ONCE, however many orders they have
 *      (orders.review_request_sent_at on any of them), and only when the
 *      company has
 *      a google_review_url configured and the customer has not switched
 *      these emails off (customers.review_opt_out_at). Each one carries
 *      the link to do so.
 *
 * An email that is turned off, shop-wide or on the order, is skipped and
 * not stamped, so turning it back on in time still sends it.
 *
 * Every send is per-row best-effort: a failure is logged and the dedup
 * stamp is NOT written, so the next run retries just that row. A stamp that
 * cannot be saved after a send is tried three times and then logged,
 * because the same email may go out again on the next run.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseAdmin } from './supabase';
import {
  sendEmail,
  brandFromSettings,
  buildAppointmentReminderHtml,
  buildInstallReminderHtml,
  buildReviewRequestHtml,
} from './email';
import { ensureCustomerToken } from './customerLink';
import { greetingName } from './customerName';
import { isEmailOn } from './emailSwitches';
import { scheduleWindow, torontoDateISO, customerLocation } from './timeText';

/** Env subset the jobs need (matches the Worker Env). */
interface JobsEnv {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  RESEND_API_KEY: string;
  RESEND_FROM?: string;
  RESEND_REPLY_TO?: string;
  /** Web app origin; the review email's opt-out link is built on it. */
  APP_URL: string;
}

/**
 * How long after an installation a review is still worth asking for. The
 * limit also stops the job writing to every past customer at once when the
 * review link is first added in Settings.
 */
const REVIEW_WINDOW_DAYS = 14;

/** How many of each email the run actually sent. */
export interface DailyJobsResult {
  appointmentReminders: number;
  installReminders: number;
  reviewRequests: number;
}

/**
 * Records that an email went out, trying three times.
 *
 * @throws When every attempt failed; the callers' per-row `catch` logs it
 *         with the row it belongs to.
 */
async function recordSent(
  sb: SupabaseClient,
  table: 'appointments' | 'orders',
  column: 'reminder_sent_at' | 'review_request_sent_at',
  id: string
): Promise<void> {
  let reason = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const { error } = await sb.from(table).update({ [column]: new Date().toISOString() }).eq('id', id);
    if (!error) return;
    reason = error.message;
  }
  throw new Error(`the email was sent, but that could not be saved, so it may be sent again: ${reason}`);
}

/** Runs both daily jobs; see the module doc for what each does. */
export async function runDailyEmailJobs(env: JobsEnv): Promise<DailyJobsResult> {
  const result: DailyJobsResult = {
    appointmentReminders: 0,
    installReminders: 0,
    reviewRequests: 0,
  };
  const sb = createSupabaseAdmin(env);
  const { data: company } = await sb
    .from('company_settings')
    .select('*')
    .eq('id', 1)
    .single();
  if (!company) return result;
  const brand = brandFromSettings(company);
  const tomorrow = torontoDateISO(1);

  /* -- 1. Day-before visit reminders (both kinds) ------------------- */
  const { data: visits } = await sb
    .from('appointments')
    .select(
      'id, kind, appointment_date, appointment_time, ' +
        'customer:customers(*), order:orders(order_number, status, email_switches)'
    )
    .eq('status', 'confirmed')
    .eq('appointment_date', tomorrow)
    .is('reminder_sent_at', null);

  for (const visit of (visits ?? []) as Array<Record<string, any>>) {
    const email = visit.customer?.email;
    // A soft-deleted customer is no longer a customer: no reminders.
    if (!email || visit.customer?.deleted_at) continue;
    const isInstall = visit.kind === 'installation';
    if (isInstall && visit.order?.status === 'installed') continue;
    const orderNumber: string | undefined = visit.order?.order_number ?? undefined;
    const win = scheduleWindow(visit.appointment_date, visit.appointment_time);
    try {
      const outcome = await sendEmail(env, {
        kind: isInstall ? 'install_reminder' : 'visit_reminder',
        switches: { shop: company, order: visit.order },
        to: email,
        subject: isInstall
          ? `Reminder: installation tomorrow — ${orderNumber ?? ''}`.trim()
          : 'Reminder: your estimate appointment tomorrow',
        html: (isInstall ? buildInstallReminderHtml : buildAppointmentReminderHtml)({
          company: brand,
          customerFirstName: greetingName(visit.customer),
          customerFullName:
            `${visit.customer?.first_name ?? ''} ${visit.customer?.last_name ?? ''}`.trim(),
          // Estimate visits carry no order — the row shows the customer.
          orderNumber: isInstall ? orderNumber : undefined,
          dateText: win.dateText,
          startText: win.startText,
          endText: win.endText,
          locationText: customerLocation(visit.customer),
        }),
      });
      if (outcome === 'off') continue;
      await recordSent(sb, 'appointments', 'reminder_sent_at', visit.id);
      if (isInstall) result.installReminders++;
      else result.appointmentReminders++;
    } catch (e) {
      console.error(`Visit reminder failed for appointment ${visit.id}:`, e);
    }
  }

  /* -- 2. Review requests ------------------------------------------ */
  const reviewUrl = String(company.google_review_url ?? '').trim();
  if (reviewUrl) {
    // Send on the 2nd Toronto calendar day after the install was marked.
    const cutoff = torontoDateISO(-2);
    const oldest = torontoDateISO(-REVIEW_WINDOW_DAYS);
    const { data: installed } = await sb
      .from('orders')
      .select('id, order_number, customer_id, installed_at, email_switches, customer:customers(*)')
      .eq('status', 'installed')
      .not('installed_at', 'is', null)
      .is('review_request_sent_at', null);
    const due = ((installed ?? []) as Array<Record<string, any>>).filter((order) => {
      const installedDay = torontoDateISO(0, new Date(order.installed_at as string));
      return installedDay <= cutoff && installedDay >= oldest;
    });
    // Customers already asked, for any order. Read only when someone is due;
    // if it cannot be read nobody is asked today, rather than asked twice.
    const asked = new Set<string>();
    if (due.length > 0) {
      const { data: earlier, error: askedError } = await sb
        .from('orders')
        .select('customer_id')
        .in('customer_id', [...new Set(due.map((o) => o.customer_id as string))])
        .not('review_request_sent_at', 'is', null);
      if (askedError) {
        console.error('Review requests skipped, earlier requests could not be read:', askedError.message);
        return result;
      }
      for (const o of earlier ?? []) asked.add(String(o.customer_id));
    }
    for (const order of due) {
      const email = order.customer?.email;
      // Skipped: nobody to write to, a soft-deleted customer, one who
      // switched these emails off (migration 57), or one already asked.
      if (!email || order.customer?.deleted_at || order.customer?.review_opt_out_at) continue;
      if (asked.has(String(order.customer_id))) continue;
      if (!isEmailOn('review_request', { shop: company, order })) continue;
      try {
        // Best effort: without a token the email still goes, minus the link.
        const linkToken = await ensureCustomerToken(sb, order.customer.id).catch(() => null);
        await sendEmail(env, {
          kind: 'review_request',
          switches: { shop: company, order },
          to: email,
          subject: `How do your new blinds look?`,
          html: buildReviewRequestHtml({
            company: brand,
            customerFirstName: greetingName(order.customer),
            reviewUrl,
            unsubscribeUrl: linkToken ? `${env.APP_URL}/email-preferences/${linkToken}` : undefined,
          }),
        });
        asked.add(String(order.customer_id));
        await recordSent(sb, 'orders', 'review_request_sent_at', order.id);
        result.reviewRequests++;
      } catch (e) {
        console.error(`Review request failed for ${order.order_number}:`, e);
      }
    }
  }

  return result;
}
