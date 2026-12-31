// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Cloudflare Worker entry point for the Blinds Nisa API.
 *
 * Configures the Hono application with global middleware (CORS, security headers),
 * mounts all route groups, and exports the Worker fetch handler along with
 * a scheduled handler for cron-triggered estimate expiry.
 *
 * This file is intentionally kept thin — all business logic lives in
 * dedicated route and lib modules.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { allowedStaffOrigin, parseOriginList } from './lib/corsOrigin';
import { runAsActor } from './lib/requestActor';
import { requireAuth, type AuthVariables } from './middleware/auth';
import type { RateLimitBinding } from './middleware/rateLimit';
import settingsRoutes from './routes/settings';
import customersRoutes from './routes/customers';
import ordersRoutes from './routes/orders';
import orderEmailsRoutes from './routes/orderEmails';
import appointmentsRoutes from './routes/appointments';
import paymentsRoutes from './routes/payments';
import publicRoutes from './routes/public';
import webhookRoutes from './routes/webhook';
import notificationsRoutes from './routes/notifications';
import inboxRoutes from './routes/inbox';
import leadIntakeRoutes from './routes/leadIntake';
import leadsRoutes from './routes/leads';
import { createSupabaseAdmin } from './lib/supabase';
import { runDailyEmailJobs } from './lib/reminders';
import { runInboxSync } from './lib/inbox/run';
import { INBOX_SYNC_CRON, isInboxSyncDue } from './lib/inbox/schedule';
import { torontoDateISO } from './lib/timeText';

/** Environment bindings provided by Cloudflare Workers runtime. */
export interface Env {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  RESEND_API_KEY: string;
  /** Optional verified sender, e.g. "Blinds Nisa <estimates@domain.com>" */
  RESEND_FROM?: string;
  /** Optional reply-to address for customer-facing emails, e.g. "info@domain.com" */
  RESEND_REPLY_TO?: string;
  APP_URL: string;
  /** Shared secret the e-Transfer Apps Script sends as a Bearer token. */
  ETRANSFER_WEBHOOK_SECRET?: string;
  /** Titan mailbox login for the inbox sync (e.g. "info@blindsnisa.com"); sync is skipped while unset. */
  TITAN_IMAP_USER?: string;
  /** Titan mailbox password — Worker secret only, never logged. */
  TITAN_IMAP_PASSWORD?: string;
  /** IMAP host, default "imap.titan.email" ([vars]). */
  TITAN_IMAP_HOST?: string;
  /** IMAP TLS port, default "993" ([vars]). */
  TITAN_IMAP_PORT?: string;
  /**
   * Cloudflare Turnstile secret for the website lead form. Optional: while
   * unset, `/intake/lead` relies on its honeypot, fill-time and rate-limit
   * checks alone; once set, every submission needs a valid token, so the
   * embed must carry the widget's `data-sitekey`.
   */
  TURNSTILE_SECRET?: string;
  /**
   * Optional extra browser origins for the staff/customer CORS policy,
   * comma-separated (e.g. a custom domain for the web app). The deployed
   * workers.dev origin and localhost are always allowed; see
   * `lib/corsOrigin.ts`.
   */
  ALLOWED_ORIGINS?: string;
  /** Rate-limit binding for `/public/*` (20 per 60 s per IP); see `middleware/rateLimit.ts`. */
  PUBLIC_LIMITER?: RateLimitBinding;
  /** Rate-limit binding for `/intake/*` (5 per 60 s per IP); see `middleware/rateLimit.ts`. */
  INTAKE_LIMITER?: RateLimitBinding;
}

const app = new Hono<{ Bindings: Env; Variables: AuthVariables }>();

/**
 * CORS for the public website lead form (`/intake/*`), which is embedded
 * on the WordPress site, a different origin from the staff app. It allows
 * ANY origin: the route takes no credentials and returns nothing private,
 * and CORS would not stop a non-browser bot anyway. Allowing any origin
 * keeps the form working if the site moves to another domain or a staging
 * copy. Registered BEFORE the global middleware, which skips this prefix.
 */
app.use('/intake/*', cors({ origin: '*', allowMethods: ['POST', 'OPTIONS'], allowHeaders: ['Content-Type'], maxAge: 86400 }));

/**
 * The staff-app and customer-page CORS policy: the deployed web Worker,
 * any origin listed in `ALLOWED_ORIGINS`, and localhost — each matched
 * exactly (`lib/corsOrigin.ts`). Applied to every path except
 * `/intake/*` by the middleware below.
 */
const staffCors = cors({
  origin: (origin, c) => allowedStaffOrigin(origin, parseOriginList((c.env as Env).ALLOWED_ORIGINS)),
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
  maxAge: 86400,
});

/**
 * Global CORS middleware. `/intake/*` has its own any-origin policy
 * (registered above) and is skipped here so the two never both answer.
 */
app.use('*', async (c, next) => {
  if (c.req.path.startsWith('/intake/')) return next();
  return staffCors(c, next);
});

/**
 * Global security headers middleware.
 * Sets Content-Security-Policy, X-Content-Type-Options, and X-Frame-Options
 * on every response to harden against common web attacks.
 */
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Content-Security-Policy', "default-src 'self'");
});

/** The 413 answer for an oversized body, shared by the limits below. */
const tooLarge = (c: Context) => c.json({ error: 'Request too large' }, 413);

/**
 * Request body caps, applied before any handler parses JSON.
 *
 * The unauthenticated groups take a few short text fields, so 32 KB is
 * generous; without a cap, anyone could make the Worker buffer and parse
 * megabytes per request. The staff API is capped at 4 MB: its largest
 * legitimate body is the 2 MB logo upload, and its largest JSON is a
 * 200-line order.
 */
app.use('/intake/*', bodyLimit({ maxSize: 32 * 1024, onError: tooLarge }));
app.use('/public/*', bodyLimit({ maxSize: 32 * 1024, onError: tooLarge }));
app.use('/webhooks/*', bodyLimit({ maxSize: 32 * 1024, onError: tooLarge }));
app.use('/api/*', bodyLimit({ maxSize: 4 * 1024 * 1024, onError: tooLarge }));

/** Health check endpoint — verifies the Worker is running. */
app.get('/api/health', (c) => {
  return c.json({ status: 'ok', timestamp: new Date().toISOString() });
});

/**
 * e-Transfer webhook — intentionally OUTSIDE /api/* so it skips JWT
 * auth; it authenticates with a shared bearer secret instead. Posted to
 * by the Gmail Apps Script.
 */
app.route('/webhooks', webhookRoutes);

/**
 * Website lead form intake — public, rate-limited, outside both /api/*
 * (no JWT) and /public/* (no maintenance gate). See routes/leadIntake.ts.
 */
app.route('/intake', leadIntakeRoutes);

/**
 * JWT verification on every /api/* route registered below this point.
 * /api/health stays public (registered above); /public/* routes are
 * intentionally outside this prefix and use rate limiting instead.
 */
app.use('/api/*', requireAuth);

/**
 * Makes the verified staff member available to the activity trail for
 * the rest of the request (`lib/requestActor.ts`). After `requireAuth`,
 * so `user` is always set here.
 */
app.use('/api/*', (c, next) => runAsActor(c.get('user').email, next));

/** Settings module — company info, catalogs, logo upload (Phase 4). */
app.route('/api/settings', settingsRoutes);

/** Customers module — CRUD with search and soft delete (Phase 5). */
app.route('/api/customers', customersRoutes);

/** Orders module — server-priced CRUD, estimates/invoices, payments. */
app.route('/api/orders', ordersRoutes);

/** One order's email on/off switches. */
app.route('/api/orders', orderEmailsRoutes);

/** Appointments — estimate visits + installations, calendar events. */
app.route('/api/appointments', appointmentsRoutes);

/** Payment reconciliation — the unmatched e-Transfer inbox. */
app.route('/api/payments', paymentsRoutes);

/** Staff Alerts feed — customer confirms, edit requests, e-Transfers. */
app.route('/api/notifications', notificationsRoutes);

/** Staff Inbox — Titan conversations, triage and filter rules. */
app.route('/api/inbox', inboxRoutes);

/** Website leads — list, new-lead count, status changes. */
app.route('/api/leads', leadsRoutes);

/** Public customer view + confirm — token-gated, rate-limited (Phase 9). */
app.route('/public', publicRoutes);

export default {
  /**
   * Main HTTP fetch handler for all incoming requests.
   * Delegates to the Hono router for route matching and middleware execution.
   */
  fetch: app.fetch,

  /**
   * Scheduled handler for Cloudflare Cron Triggers. Two daily runs:
   *
   *   0 6 * * *  — expires every 'sent' order whose estimate validity
   *                date (Toronto calendar) has passed (the defensive
   *                per-read check in the order routes covers the window
   *                between runs).
   *   0 14 * * * — customer emails at 10 AM Toronto (EDT; 9 AM in
   *                winter): day-before appointment + installation
   *                reminders and review requests 2 days after install.
   *   every minute — Titan inbox sync (INBOX_SYNC_CRON; INBOX + Sent →
   *                email_threads / email_messages). Actually syncs every
   *                minute 08:00–22:00 Toronto and every 10th minute
   *                otherwise (lib/inbox/schedule.ts); see lib/inbox/run.ts.
   *                Checked FIRST: the final branch below runs auto-expiry
   *                for any cron it does not recognise.
   */
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        if (event.cron === INBOX_SYNC_CRON) {
          if (isInboxSyncDue(new Date(event.scheduledTime))) await runInboxSync(env);
          return;
        }
        if (event.cron === '0 14 * * *') {
          const sent = await runDailyEmailJobs(env);
          console.log(
            `Daily emails: ${sent.appointmentReminders} appointment reminder(s), ` +
              `${sent.installReminders} install reminder(s), ` +
              `${sent.reviewRequests} review request(s) (${event.cron})`
          );
          return;
        }
        const sb = createSupabaseAdmin(env);
        const today = torontoDateISO();
        const { data, error } = await sb
          .from('orders')
          .update({ status: 'expired' })
          .eq('status', 'sent')
          .lt('expiry_date', today)
          .select('id');
        if (error) console.error('Auto-expiry failed:', error.message);
        else console.log(`Auto-expiry: ${data?.length ?? 0} order(s) expired (${event.cron})`);
      })()
    );
  },
};
