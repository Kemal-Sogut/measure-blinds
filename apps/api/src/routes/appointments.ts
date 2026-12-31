// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Appointments route group — mounted at `/api/appointments` behind
 * `requireAuth`. One APPOINTMENT models a scheduled home visit of
 * either kind:
 *   kind = 'estimate'      — free in-home estimate visit, attached to a
 *                            CUSTOMER only (never to an order).
 *   kind = 'installation'  — attached to the (ready) order being
 *                            installed; its emails reference the order
 *                            number.
 *
 * Endpoints:
 *   GET    /calendar       unified events for the Calendar tab —
 *                          `?from=&to=` (inclusive ISO dates)
 *   GET    /order/:orderId the installation visit attached to an order
 *                          (or null) — the order page's panel
 *   POST   /               create + email the customer
 *   POST   /:id/propose    re-propose a new time (same public link)
 *   POST   /:id/confirm    staff-side confirm — the customer agreed
 *                          through another channel; no email is sent
 *   DELETE /:id            email the customer that it is cancelled, then
 *                          remove it (`?notify=0` skips the email)
 *
 * Estimate visits are CONFIRMED the moment they are created — there is
 * no approval step for the customer. Their email is a booking
 * confirmation whose public page (`/appointment/:token`) still lets
 * them request a different time. Installations keep the proposal flow:
 * the email asks the customer to confirm the window or request another
 * time. Either way the ordering mirrors the order emails: email FIRST,
 * persist after — a failed send leaves the schedule untouched. A date
 * that does not exist or has passed (400) and an hour another visit
 * already takes (409 `slot_taken`, unless `force: true`) are refused
 * before that email (`lib/visitClash.ts`).
 *
 * An estimate visit for a customer with NO email on file is booked
 * silently: nothing is sent, everything else (status, public token) is
 * identical. Installations still require an email address because their
 * flow depends on the customer answering the proposal.
 */

import { Hono } from 'hono';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSupabaseAdmin } from '../lib/supabase';
import {
  sendEmail,
  brandFromSettings,
  buildAppointmentBookedHtml,
  buildInstallationProposalHtml,
} from '../lib/email';
import { scheduleWindow, customerLocation } from '../lib/timeText';
import { displayName, greetingName } from '../lib/customerName';
import { realIsoDate } from '../lib/dateInput';
import { currentActorEmail } from '../lib/requestActor';
import { refuseBooking } from '../lib/visitClash';
import { announceVisitCancelled, type CancellableVisit } from '../lib/appointmentCancel';
import type { AuthVariables } from '../middleware/auth';
import type { Env } from '../index';

const app = new Hono<{ Bindings: Env; Variables: AuthVariables }>();

/* ------------------------------------------------------------------ */
/* Validation schemas                                                  */
/* ------------------------------------------------------------------ */

/** A real calendar date (`lib/dateInput.ts`): shape alone let Feb 31 through. */
const isoDate = realIsoDate;

/** 24-hour clock time, HH:MM. */
const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');

/** Query params for GET /calendar — an inclusive date-only range. */
const calendarRangeSchema = z.object({ from: isoDate, to: isoDate }).strict();

/** Fixed page size for the paginated "See All" appointments list. */
const LIST_PAGE_SIZE = 20;

/**
 * Query params for GET / (the "See All" list): an optional kind filter,
 * a 1-based page number, and an optional `customer_id` that narrows the
 * list to one customer's visits (the order page's Appointments view).
 * All arrive as strings on the query and are coerced/validated here so a
 * bad `?page=abc` or a non-UUID customer id fails loudly (400) rather
 * than silently paging from row NaN or matching nothing.
 */
const listQuerySchema = z
  .object({
    kind: z.enum(['estimate', 'installation', 'all']).default('all'),
    page: z.coerce.number().int().min(1).default(1),
    customer_id: z.string().uuid().optional(),
  })
  .strict();

/**
 * Payload for POST / — an estimate visit targets a customer, an
 * installation targets a ready order (its customer is derived).
 */
const createSchema = z
  .object({
    kind: z.enum(['estimate', 'installation']),
    customer_id: z.string().uuid().optional(),
    order_id: z.string().uuid().optional(),
    appointment_date: isoDate,
    appointment_time: clockTime,
    message: z.string().max(1000).optional(),
    /**
     * Book even though another visit overlaps this hour. The app sends it
     * only after staff confirm; without it an overlap is a 409 `slot_taken`.
     */
    force: z.boolean().optional(),
  })
  .strict();

/** Payload for POST /:id/propose — a new time for an existing visit. */
const reproposeSchema = z
  .object({
    appointment_date: isoDate,
    appointment_time: clockTime,
    message: z.string().max(1000).optional(),
    /**
     * Book even though another visit overlaps this hour. The app sends it
     * only after staff confirm; without it an overlap is a 409 `slot_taken`.
     */
    force: z.boolean().optional(),
  })
  .strict();

function firstZodIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.join('.') || 'payload'}: ${issue.message}` : 'Invalid payload';
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

/** Columns + joins every read in this module uses. */
const APPT_SELECT =
  'id, kind, order_id, appointment_date, appointment_time, status, response_note, public_token, ' +
  'customer:customers(*), order:orders(id, order_number, status, email_switches)';

/**
 * Best-effort activity-trail entry on an installation's order.
 *
 * `source` marks who caused the entry: 'staff' (the default, so all
 * existing call sites are unchanged) or 'customer' for anything driven
 * from the token'd public page. The web trail renders customer rows on
 * a light-blue background.
 */
async function logOrderEvent(
  sb: SupabaseClient,
  orderId: string,
  message: string,
  source: 'staff' | 'customer' = 'staff'
): Promise<void> {
  try {
    await sb.from('order_logs').insert({
      order_id: orderId,
      message,
      source,
      // Who did it: the signed-in staff member (`lib/requestActor.ts`).
      // Never set for a customer entry, and empty for system events.
      actor_email: source === 'staff' ? currentActorEmail() : '',
    });
  } catch {
    // Logging is diagnostic only — never block the caller's mutation.
  }
}

/**
 * Emails the kind-appropriate message for a visit window. Estimate
 * visits get the booking-confirmation template (customer name, no
 * order reference — the time is already settled); installations get
 * the installation proposal with the order number and a confirm step.
 * Throws on send failure so callers can leave state untouched.
 *
 * @returns Whether an email went out; false when that email is turned off.
 */
async function sendProposalEmail(
  env: Env,
  opts: {
    company: Record<string, any>;
    customer: Record<string, any>;
    kind: 'estimate' | 'installation';
    orderNumber?: string;
    /** The installation's order, for its email exceptions. */
    order?: { email_switches?: unknown } | null;
    dateIso: string;
    time: string;
    token: string;
    message?: string;
  }
): Promise<boolean> {
  const win = scheduleWindow(opts.dateIso, opts.time);
  const viewUrl = `${env.APP_URL}/appointment/${opts.token}`;
  const fullName = displayName(opts.customer);
  if (opts.kind === 'installation') {
    const outcome = await sendEmail(env, {
      kind: 'install_proposal',
      switches: { shop: opts.company, order: opts.order },
      to: opts.customer.email,
      subject: `Installation time for order ${opts.orderNumber}`,
      html: buildInstallationProposalHtml({
        company: brandFromSettings(opts.company),
        customerFirstName: greetingName(opts.customer),
        orderNumber: opts.orderNumber ?? '',
        dateText: win.dateText,
        startText: win.startText,
        endText: win.endText,
        viewUrl,
        message: opts.message,
      }),
    });
    return outcome === 'sent';
  } else {
    const outcome = await sendEmail(env, {
      kind: 'visit_booked',
      switches: { shop: opts.company },
      to: opts.customer.email,
      subject: 'Your estimate appointment is booked',
      html: buildAppointmentBookedHtml({
        company: brandFromSettings(opts.company),
        customerFirstName: greetingName(opts.customer),
        customerFullName: fullName,
        dateText: win.dateText,
        startText: win.startText,
        endText: win.endText,
        locationText: customerLocation(opts.customer),
        viewUrl,
        message: opts.message,
      }),
    });
    return outcome === 'sent';
  }
}

/** Ends an activity-log line about a visit whose email is turned off. */
const NOT_EMAILED = ' Customer not emailed: that email is turned off.';

/** Loads the company settings singleton (needed for email branding). */
async function loadCompany(sb: SupabaseClient) {
  const { data } = await sb.from('company_settings').select('*').eq('id', 1).single();
  return data;
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

/**
 * Paginated "See All" appointments list (the calendar's See All page):
 * every appointment (optionally filtered to one kind and/or one
 * customer), newest first
 * (date desc, then time desc), 20 per page. Returns the same
 * lightweight event shape as `/calendar` plus pagination metadata
 * (`page`, `page_size`, `total`, `total_pages`) so the client can
 * render the pager without a second count request.
 *
 * Registered before `/:id` so the literal path wins (locked routing
 * pattern: literal routes precede param routes in a Hono group).
 */
app.get('/', async (c) => {
  const parsed = listQuerySchema.safeParse({
    kind: c.req.query('kind') ?? undefined,
    page: c.req.query('page') ?? undefined,
    customer_id: c.req.query('customer_id') ?? undefined,
  });
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const { kind, page, customer_id } = parsed.data;

  const sb = createSupabaseAdmin(c.env);
  const fromRow = (page - 1) * LIST_PAGE_SIZE;
  const toRow = fromRow + LIST_PAGE_SIZE - 1;

  let query = sb
    .from('appointments')
    .select(
      'id, kind, order_id, appointment_date, appointment_time, status, ' +
        // email/phone are here only so the calendar and the visit list
        // can label a customer who has no name at all (see the shared
        // `displayName` fallback chain) — neither is displayed as such.
        'order:orders(order_number), customer:customers(first_name, last_name, email, phone)',
      { count: 'exact' }
    )
    .order('appointment_date', { ascending: false })
    .order('appointment_time', { ascending: false })
    .range(fromRow, toRow);
  if (kind !== 'all') query = query.eq('kind', kind);
  // Installations carry the customer too (copied from the order at
  // booking), so one column filter covers both kinds.
  if (customer_id) query = query.eq('customer_id', customer_id);

  const { data, count, error } = await query;
  if (error) return c.json({ error: error.message }, 500);

  const events = (data ?? []).map((a: Record<string, any>) => ({
    id: a.id,
    kind: a.kind,
    date: a.appointment_date,
    time: a.appointment_time,
    schedule_status: a.status,
    order_id: a.order_id,
    order_number: a.order?.order_number ?? '',
    customer: a.customer,
  }));
  const total = count ?? 0;
  return c.json({
    data: events,
    page,
    page_size: LIST_PAGE_SIZE,
    total,
    total_pages: Math.max(1, Math.ceil(total / LIST_PAGE_SIZE)),
  });
});

/**
 * Unified calendar events for the Calendar tab: both kinds in one list,
 * sorted by date then time. `order_id`/`order_number` are null/'' for
 * estimate visits.
 */
app.get('/calendar', async (c) => {
  const parsed = calendarRangeSchema.safeParse({
    from: c.req.query('from'),
    to: c.req.query('to'),
  });
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const { from, to } = parsed.data;

  const sb = createSupabaseAdmin(c.env);
  const { data, error } = await sb
    .from('appointments')
    .select(
      'id, kind, order_id, appointment_date, appointment_time, status, ' +
        // email/phone are here only so the calendar and the visit list
        // can label a customer who has no name at all (see the shared
        // `displayName` fallback chain) — neither is displayed as such.
        'order:orders(order_number), customer:customers(first_name, last_name, email, phone)'
    )
    .gte('appointment_date', from)
    .lte('appointment_date', to)
    .order('appointment_date', { ascending: true })
    .order('appointment_time', { ascending: true });
  if (error) return c.json({ error: error.message }, 500);

  const events = (data ?? []).map((a: Record<string, any>) => ({
    id: a.id,
    kind: a.kind,
    date: a.appointment_date,
    time: a.appointment_time,
    schedule_status: a.status,
    order_id: a.order_id,
    order_number: a.order?.order_number ?? '',
    customer: a.customer,
  }));
  return c.json({ data: events });
});

/**
 * The installation appointment attached to one order, or null when the
 * order has nothing scheduled — read by the order page's Installation
 * panel. (An order has at most one appointment — unique index.)
 */
app.get('/order/:orderId', async (c) => {
  const orderId = c.req.param('orderId');
  const sb = createSupabaseAdmin(c.env);
  const { data, error } = await sb
    .from('appointments')
    .select(APPT_SELECT)
    .eq('order_id', orderId)
    .maybeSingle();
  if (error) return c.json({ error: error.message }, 500);
  return c.json({ data: data ?? null });
});

/**
 * A single appointment by its id, with its joined customer (full
 * record, so the details page can show contact + address) and, for
 * installations, the summary order fields. Drives the staff-side
 * appointment-details page (`/appointments/:id`) reached by tapping any
 * appointment on the calendar or the See All list.
 *
 * Registered after the literal `/calendar` and `/order/:orderId` reads
 * so those paths are not swallowed by this `/:id` param route.
 * 404 when the id is unknown.
 */
app.get('/:id', async (c) => {
  const id = c.req.param('id');
  const sb = createSupabaseAdmin(c.env);
  const { data, error } = await sb
    .from('appointments')
    .select(APPT_SELECT)
    .eq('id', id)
    .maybeSingle();
  if (error) return c.json({ error: error.message }, 500);
  if (!data) return c.json({ error: 'Appointment not found' }, 404);
  return c.json({ data });
});

/**
 * Books a new visit and emails the customer when there is an address to
 * email.
 *
 * kind='estimate': requires `customer_id`. NO order is attached — ever.
 * The visit is created CONFIRMED (no approval step) and the email is a
 * booking confirmation. A customer with no email on file is booked with
 * no email sent at all.
 * kind='installation': requires `order_id` pointing at a READY order;
 * the customer comes from the order. An order has at most one
 * installation appointment (unique index) — re-booking replaces the
 * schedule on the existing row so previously emailed links keep
 * working.
 *
 * Every answer carries `customer_emailed`. When the email is turned off
 * (`lib/emailSwitches.ts`) the visit is still booked and it is false.
 */
app.post('/', async (c) => {
  const parsed = createSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const input = parsed.data;
  const sb = createSupabaseAdmin(c.env);

  const company = await loadCompany(sb);
  if (!company) return c.json({ error: 'Company settings not found' }, 500);

  if (input.kind === 'estimate') {
    if (!input.customer_id) return c.json({ error: 'customer_id is required for an estimate appointment.' }, 400);
    if (input.order_id) return c.json({ error: 'An estimate appointment never attaches to an order.' }, 400);

    const { data: customer } = await sb
      .from('customers')
      .select('*')
      .eq('id', input.customer_id)
      .is('deleted_at', null)
      .maybeSingle();
    if (!customer) return c.json({ error: 'Customer not found' }, 404);

    const refusal = await refuseBooking(sb, input);
    if (refusal) return c.json(refusal.body, refusal.status);

    const token = crypto.randomUUID();
    // A customer with no email on file is still bookable — the visit is
    // simply scheduled silently. The token is minted either way so the
    // public page keeps working if the address is added later.
    let emailed = false;
    if (customer.email) {
      try {
        emailed = await sendProposalEmail(c.env, {
          company,
          customer,
          kind: 'estimate',
          dateIso: input.appointment_date,
          time: input.appointment_time,
          token,
          message: input.message,
        });
      } catch (e) {
        return c.json({ error: e instanceof Error ? e.message : 'Email send failed' }, 502);
      }
    }

    const { data, error } = await sb
      .from('appointments')
      .insert({
        kind: 'estimate',
        customer_id: customer.id,
        appointment_date: input.appointment_date,
        appointment_time: input.appointment_time,
        // No approval step — an estimate visit is booked as confirmed.
        status: 'confirmed',
        confirmed_at: new Date().toISOString(),
        public_token: token,
      })
      .select(APPT_SELECT)
      .single();
    if (error) return c.json({ error: error.message }, 500);
    return c.json({ data: { ...(data as object), customer_emailed: emailed } });
  }

  // kind === 'installation'
  if (!input.order_id) return c.json({ error: 'order_id is required for an installation.' }, 400);

  const { data: order } = await sb
    .from('orders')
    .select('id, order_number, status, email_switches, customer:customers(*)')
    .eq('id', input.order_id)
    .maybeSingle();
  if (!order) return c.json({ error: 'Order not found' }, 404);
  if (order.status !== 'ready') {
    return c.json(
      { error: `Installation can only be proposed on a ready order (this one is ${order.status}).` },
      409
    );
  }
  const customer = order.customer as Record<string, any> | null;
  if (!customer?.email) return c.json({ error: 'This customer has no email address.' }, 400);

  // Reuse the order's existing installation appointment (and its token)
  // when re-booking; mint a fresh row + token otherwise.
  const { data: existing } = await sb
    .from('appointments')
    .select('id, public_token')
    .eq('order_id', order.id)
    .maybeSingle();
  const token: string = existing?.public_token ?? crypto.randomUUID();

  const refusal = await refuseBooking(sb, input, existing?.id);
  if (refusal) return c.json(refusal.body, refusal.status);

  let emailed: boolean;
  try {
    emailed = await sendProposalEmail(c.env, {
      company,
      customer,
      kind: 'installation',
      orderNumber: order.order_number,
      order,
      dateIso: input.appointment_date,
      time: input.appointment_time,
      token,
      message: input.message,
    });
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'Email send failed' }, 502);
  }

  const fields = {
    appointment_date: input.appointment_date,
    appointment_time: input.appointment_time,
    status: 'proposed',
    confirmed_at: null,
    response_note: '',
    reminder_sent_at: null,
  };
  const { data, error } = existing
    ? await sb
        .from('appointments')
        .update(fields)
        .eq('id', existing.id)
        .select(APPT_SELECT)
        .single()
    : await sb
        .from('appointments')
        .insert({
          ...fields,
          kind: 'installation',
          customer_id: customer.id,
          order_id: order.id,
          public_token: token,
        })
        .select(APPT_SELECT)
        .single();
  if (error) return c.json({ error: error.message }, 500);

  await logOrderEvent(
    sb,
    order.id,
    `Installation proposed for ${input.appointment_date} at ${input.appointment_time}.${emailed ? '' : NOT_EMAILED}`
  );
  return c.json({ data: { ...(data as object), customer_emailed: emailed } });
});

/**
 * Re-proposes a new time for an existing visit (either kind): clears
 * the customer's previous response and the reminder stamp, keeps the
 * SAME public token (already-emailed links stay valid), and emails a
 * fresh message when the customer has an address. Installations reset
 * to `proposed` (the customer confirms again) and still 400 without an
 * email; estimate visits have no approval step, so the new time lands
 * directly as `confirmed` and sends nothing when there is no address.
 */
app.post('/:id/propose', async (c) => {
  const parsed = reproposeSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: firstZodIssue(parsed.error) }, 400);
  const input = parsed.data;
  const id = c.req.param('id');
  const sb = createSupabaseAdmin(c.env);

  const { data: apptRow } = await sb
    .from('appointments')
    .select(APPT_SELECT)
    .eq('id', id)
    .maybeSingle();
  const appt = apptRow as Record<string, any> | null;
  if (!appt) return c.json({ error: 'Appointment not found' }, 404);

  const refusal = await refuseBooking(sb, input, id);
  if (refusal) return c.json(refusal.body, refusal.status);

  const customer = appt.customer as Record<string, any> | null;
  // Estimate visits are bookable for a customer with no email on file,
  // so re-timing one must stay possible too — it just sends nothing.
  // Installations still require an address: their whole point is the
  // confirm/request-another-time round trip.
  if (!customer?.email && appt.kind !== 'estimate') {
    return c.json({ error: 'This customer has no email address.' }, 400);
  }

  const company = await loadCompany(sb);
  if (!company) return c.json({ error: 'Company settings not found' }, 500);

  let emailed = false;
  if (customer?.email) {
    try {
      emailed = await sendProposalEmail(c.env, {
        company,
        customer,
        kind: appt.kind,
        orderNumber: (appt.order as Record<string, any> | null)?.order_number,
        order: appt.order,
        dateIso: input.appointment_date,
        time: input.appointment_time,
        token: appt.public_token,
        message: input.message,
      });
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : 'Email send failed' }, 502);
    }
  }

  const isEstimate = appt.kind === 'estimate';
  const { data, error } = await sb
    .from('appointments')
    .update({
      appointment_date: input.appointment_date,
      appointment_time: input.appointment_time,
      status: isEstimate ? 'confirmed' : 'proposed',
      confirmed_at: isEstimate ? new Date().toISOString() : null,
      response_note: '',
      reminder_sent_at: null,
    })
    .eq('id', id)
    .select(APPT_SELECT)
    .single();
  if (error) return c.json({ error: error.message }, 500);

  if (appt.order_id) {
    await logOrderEvent(
      sb,
      appt.order_id,
      `Installation re-proposed for ${input.appointment_date} at ${input.appointment_time}.${emailed ? '' : NOT_EMAILED}`
    );
  }
  return c.json({ data: { ...(data as object), customer_emailed: emailed } });
});

/**
 * Staff-side confirm — the user records that the customer agreed to
 * the time through another channel (phone, text, in person). Unlike
 * the customer's public confirm this works from any non-confirmed
 * status and sends NO email.
 * 404 unknown id · 409 already confirmed.
 */
app.post('/:id/confirm', async (c) => {
  const id = c.req.param('id');
  const sb = createSupabaseAdmin(c.env);
  const { data: appt } = await sb
    .from('appointments')
    .select('id, kind, order_id, status')
    .eq('id', id)
    .maybeSingle();
  if (!appt) return c.json({ error: 'Appointment not found' }, 404);
  if (appt.status === 'confirmed') {
    return c.json({ error: 'This appointment is already confirmed.' }, 409);
  }

  const { data, error } = await sb
    .from('appointments')
    .update({ status: 'confirmed', confirmed_at: new Date().toISOString() })
    .eq('id', id)
    .select(APPT_SELECT)
    .single();
  if (error) return c.json({ error: error.message }, 500);

  if (appt.order_id) {
    await logOrderEvent(sb, appt.order_id, 'Installation time confirmed by staff.');
  }
  return c.json({ data });
});

/**
 * Removes an appointment (either kind) and tells the customer.
 *
 * When the visit is upcoming, was announced to the customer and they
 * have an email address (`lib/appointmentCancel.ts`), a cancellation
 * email is sent FIRST and the row is deleted only after it succeeds
 * (email-then-persist): a failed send answers 502 and removes nothing,
 * so a customer is never left expecting a visit that silently vanished.
 * The 502 carries `code: 'notify_failed'`, on which the app offers to
 * remove the visit without emailing.
 * `?notify=0` skips the email for the cases where staff have already
 * spoken to the customer.
 *
 * Responds `{ id, customer_notified }` so the app can say which happened.
 */
app.delete('/:id', async (c) => {
  const id = c.req.param('id');
  const notify = c.req.query('notify') !== '0';
  const sb = createSupabaseAdmin(c.env);
  const { data: row } = await sb
    .from('appointments')
    .select(APPT_SELECT)
    .eq('id', id)
    .maybeSingle();
  const existing = row as (CancellableVisit & { id: string; order_id: string | null }) | null;
  if (!existing) return c.json({ error: 'Appointment not found' }, 404);

  let customerNotified = false;
  if (notify) {
    try {
      customerNotified = (await announceVisitCancelled(c.env, sb, existing)) === 'sent';
    } catch (e) {
      return c.json(
        {
          error:
            `The customer could not be emailed, so the appointment was NOT removed ` +
            `(${e instanceof Error ? e.message : 'send failed'}). Try again, or remove it without notifying.`,
          code: 'notify_failed',
        },
        502
      );
    }
  }

  const { error } = await sb.from('appointments').delete().eq('id', id);
  if (error) return c.json({ error: error.message }, 500);

  if (existing.order_id) {
    await logOrderEvent(
      sb,
      existing.order_id,
      customerNotified ? 'Installation time cleared; the customer was emailed.' : 'Installation time cleared.'
    );
  }
  return c.json({ data: { id, customer_notified: customerNotified } });
});

export default app;
