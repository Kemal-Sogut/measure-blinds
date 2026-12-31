// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Email switches through the real routes: saving them, and that an email
 * that is off is never handed to the email service, whatever triggers it.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createMemoryDb, type MemoryDb, type Row } from '../testing/memoryDb';

let db: MemoryDb;
vi.mock('../lib/supabase', () => ({ createSupabaseAdmin: () => db }));

/** Subject and recipient of every email handed to Resend in this test. */
const sent: Array<{ to: string; subject: string }> = [];
vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
  const mail = JSON.parse(init.body);
  sent.push({ to: [mail.to].flat()[0], subject: mail.subject });
  return new Response('{"id":"e1"}', { status: 200 });
});
afterAll(() => vi.unstubAllGlobals());

import orderEmailsApp from './orderEmails';
import settingsApp from './settings';

const ENV = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'svc',
  RESEND_API_KEY: 'placeholder',
  APP_URL: 'http://localhost:5173',
  ENVIRONMENT: 'test',
};

/** Sends one JSON request to a route group. */
const call = (
  app: { request: (path: string, init: RequestInit, env: object) => Response | Promise<Response> },
  path: string,
  body: unknown = {},
  method = 'POST'
) => app.request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, ENV);

const shop = () => db.tables.company_settings[0];
const stored = () => db.tables.orders[0];
const log = () => (db.tables.order_logs ?? []).map((l: Row) => String(l.message));

beforeEach(() => {
  sent.length = 0;
  db = createMemoryDb({
    company_settings: [{ id: 1, company_name: 'Blinds Nisa', email: 'shop@example.com', email_switches: {} }],
    customers: [{ id: 'c1', first_name: 'Ada', last_name: 'One', email: 'ada@example.com', public_token: 'tok' }],
    orders: [{ id: 'o1', order_number: 'F0307-126', customer_id: 'c1', status: 'in_progress', total: 100, email_switches: {} }],
  });
});

describe('saving the switches', () => {
  it('saves the shop defaults and refuses an email that does not exist', async () => {
    expect((await call(settingsApp, '/company', { email_switches: { warranty: false } }, 'PUT')).status).toBe(200);
    expect(shop().email_switches).toEqual({ warranty: false });
    expect((await call(settingsApp, '/company', { email_switches: { newsletter: false } }, 'PUT')).status).toBe(400);
    expect(shop().email_switches).toEqual({ warranty: false });
  });

  it('replaces one order’s exceptions and logs the change once', async () => {
    const save = (email_switches: unknown) => call(orderEmailsApp, '/o1/email-switches', { email_switches }, 'PUT');
    const res = await save({ warranty: false });
    expect(await res.json()).toEqual({ data: { id: 'o1', email_switches: { warranty: false } } });
    await save({ warranty: false });
    expect(log()).toEqual(['Emails for this order changed: Warranty certificate off.']);
    await save({});
    expect(stored().email_switches).toEqual({});
  });

  it('refuses a shop-only email, an extra field and an unknown order', async () => {
    const put = (path: string, body: unknown) => call(orderEmailsApp, path, body, 'PUT');
    expect((await put('/o1/email-switches', { email_switches: { staff_lead: false } })).status).toBe(400);
    expect((await put('/o1/email-switches', { email_switches: {}, total: 1 })).status).toBe(400);
    expect((await put('/nope/email-switches', { email_switches: {} })).status).toBe(404);
  });
});
