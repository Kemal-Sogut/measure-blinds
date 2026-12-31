// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Tests for the daily email job (`reminders.ts`): who gets a day-before
 * visit reminder, who gets a review request, and that neither repeats.
 *
 * Cases marked `it.fails` are gaps found by the 2026-12-27 audit: they
 * state the wanted behaviour, which does not hold yet. Once fixed they turn
 * red; change `it.fails` to `it`.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createMemoryDb, type MemoryDb, type Row } from '../testing/memoryDb';

let db: MemoryDb;
vi.mock('./supabase', () => ({ createSupabaseAdmin: () => db }));

/** Every email handed to Resend in the current test. */
const sent: Array<{ to: string; subject: string; html: string }> = [];
/** When true Resend rejects the send. */
let rejectSends = false;
vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
  if (rejectSends) return new Response('{"message":"nope"}', { status: 500 });
  const mail = JSON.parse(init.body);
  sent.push({ to: [mail.to].flat()[0], subject: mail.subject, html: mail.html });
  return new Response('{"id":"e1"}', { status: 200 });
});
afterAll(() => vi.unstubAllGlobals());

import { runDailyEmailJobs } from './reminders';
import { torontoDateISO } from './timeText';

const ENV = { SUPABASE_URL: 'x', SUPABASE_SERVICE_ROLE_KEY: 'x', RESEND_API_KEY: 'x', APP_URL: 'http://localhost:5173' };
const CUSTOMER: Row = { id: 'c1', first_name: 'Ada', last_name: 'One', email: 'ada@example.com', public_token: 'tok' };

/** A confirmed installation visit tomorrow. */
const visit = (over: Row = {}): Row => ({
  id: 'a1', kind: 'installation', status: 'confirmed', reminder_sent_at: null,
  appointment_date: torontoDateISO(1), appointment_time: '09:00:00',
  customer: CUSTOMER, order: { order_number: 'F0307-126', status: 'ready' }, order_id: 'o1', ...over,
});

/** An order installed `days` ago. */
const installed = (days: number, over: Row = {}): Row => ({
  id: 'o1', order_number: 'F0307-126', status: 'installed', customer_id: 'c1', customer: CUSTOMER,
  installed_at: new Date(Date.now() - days * 86_400_000).toISOString(), review_request_sent_at: null, ...over,
});

beforeEach(() => {
  sent.length = 0;
  rejectSends = false;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db = createMemoryDb({
    company_settings: [{ id: 1, company_name: 'Blinds Nisa', google_review_url: 'https://example.com/review' }],
    customers: [CUSTOMER],
  });
});

describe('visit reminders', () => {
  it('reminds a customer of a confirmed visit tomorrow, once', async () => {
    db.tables.appointments = [visit()];
    await runDailyEmailJobs(ENV);
    await runDailyEmailJobs(ENV);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'ada@example.com', subject: 'Reminder: installation tomorrow — F0307-126' });
  });

  it('skips unconfirmed visits, other days, and deleted customers', async () => {
    db.tables.appointments = [
      visit({ id: 'a1', status: 'proposed' }),
      visit({ id: 'a2', appointment_date: torontoDateISO(2) }),
      visit({ id: 'a3', customer: { ...CUSTOMER, deleted_at: '2026-01-01' } }),
    ];
    await runDailyEmailJobs(ENV);
    expect(sent).toHaveLength(0);
  });

  it('leaves the stamp empty when the send fails, so the next run retries', async () => {
    db.tables.appointments = [visit()];
    rejectSends = true;
    await runDailyEmailJobs(ENV);
    expect(db.tables.appointments[0].reminder_sent_at).toBeNull();
  });

  it('does not say "installation tomorrow" for an order already installed', async () => {
    db.tables.orders = [installed(0)];
    db.tables.appointments = [visit({ order: { order_number: 'F0307-126', status: 'installed' } })];
    await runDailyEmailJobs(ENV);
    expect(sent).toHaveLength(0);
  });

  it('greets a customer with no first name properly', async () => {
    db.tables.appointments = [visit({ customer: { ...CUSTOMER, first_name: '' } })];
    await runDailyEmailJobs(ENV);
    expect(sent).toHaveLength(1);
    expect(sent[0].html).not.toContain('Hi  &mdash;');
  });
});

describe('review requests', () => {
  it('asks from the second day after installation, once', async () => {
    db.tables.orders = [installed(3)];
    await runDailyEmailJobs(ENV);
    await runDailyEmailJobs(ENV);
    expect(sent.map((m) => m.subject)).toEqual(['How do your new blinds look?']);
  });

  it('skips a same-day install, an opted-out customer, and a shop with no review link', async () => {
    db.tables.orders = [installed(0), installed(3, { id: 'o2', customer: { ...CUSTOMER, review_opt_out_at: '2026-01-01' } })];
    await runDailyEmailJobs(ENV);
    db.tables.orders = [installed(3)];
    db.tables.company_settings[0].google_review_url = '';
    await runDailyEmailJobs(ENV);
    expect(sent).toHaveLength(0);
  });

  it('does not ask about an installation from a year ago', async () => {
    db.tables.orders = [installed(365)];
    await runDailyEmailJobs(ENV);
    expect(sent).toHaveLength(0);
  });

  it('asks a customer with two installed orders only once', async () => {
    db.tables.orders = [installed(3), installed(3, { id: 'o2', order_number: 'F0307-226' })];
    await runDailyEmailJobs(ENV);
    expect(sent).toHaveLength(1);
  });

  it('does not ask a customer who was asked for an earlier order', async () => {
    db.tables.orders = [
      installed(200, { id: 'o0', order_number: 'F0101-126', review_request_sent_at: '2026-01-05T15:00:00.000Z' }),
      installed(3),
    ];
    await runDailyEmailJobs(ENV);
    expect(sent).toHaveLength(0);
  });

  it.fails('reports it when the sent stamp cannot be saved, since the email will repeat', async () => {
    db.tables.orders = [installed(3)];
    db.failures['orders.update'] = { message: 'database unavailable' };
    await runDailyEmailJobs(ENV);
    expect(sent).toHaveLength(1);
    expect(console.error).toHaveBeenCalled();
  });
});
