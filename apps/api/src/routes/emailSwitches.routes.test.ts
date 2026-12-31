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

import { runDailyEmailJobs } from '../lib/reminders';
import { FORM_PAYLOAD } from '../lib/leadFixture';
import { torontoDateISO } from '../lib/timeText';
import appointmentsApp from './appointments';
import customersApp from './customers';
import leadIntakeApp from './leadIntake';
import leadsApp from './leads';
import orderEmailsApp from './orderEmails';
import ordersApp from './orders';
import publicApp from './public';
import settingsApp from './settings';
import { EMAIL_KINDS, type EmailKind } from '../lib/emailSwitches';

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

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const PAYMENT_ID = '22222222-2222-4222-8222-222222222222';
const LEAD_ID = '33333333-3333-4333-8333-333333333333';
const TOKEN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const CUSTOMER: Row = { id: 'c1', first_name: 'Ada', last_name: 'One', email: 'ada@example.com', public_token: 'tok' };
const SLOT = { appointment_date: torontoDateISO(1), appointment_time: '09:00' };

/** Puts one order in the database, at the stage a case needs. */
function seedOrder(over: Row = {}): void {
  db.tables.orders = [
    {
      id: ORDER_ID, order_number: 'F0307-126', customer_id: 'c1', status: 'in_progress', title: null,
      order_date: '2026-07-03', expiry_date: '2099-01-01', subtotal: 100, discount_type: 'percent', discount_value: 0,
      discount_amount: 0, taxable_amount: 100, tax_rate: 0.13, tax_amount: 13, total: 113, public_token: TOKEN,
      terms_snapshot: 'Terms', confirmed_at: '2026-07-04T10:00:00.000Z', cancel_requested_at: null, cancel_request_note: '',
      warranty_sent_at: null, warranty_starts_on: null, review_request_sent_at: null, email_switches: {}, ...over,
    },
  ];
  db.tables.line_items = [
    { id: 'l1', uid: 'u1', order_id: ORDER_ID, item_type: 'custom', title: 'Valance', description: '', position: 0, quantity: 1, unit_price: 100, line_total: 100, hidden: false, addons: [], attributes: {}, panels: [] },
  ];
}
const pay = (amount: number) => {
  db.tables.payments = [{ id: PAYMENT_ID, order_id: ORDER_ID, amount, paid_on: '2026-07-05', note: '', receipt_sent_at: null }];
};
/** Puts one visit in the database, with the embeds the routes read. */
const seedVisit = (kind: 'installation' | 'estimate', over: Row = {}) => {
  const order = kind === 'installation' ? db.tables.orders[0] : null;
  db.tables.appointments = [
    { id: 'a1', kind, order_id: order ? ORDER_ID : null, ...SLOT, status: 'confirmed', reminder_sent_at: null, public_token: TOKEN, customer: CUSTOMER, order, ...over },
  ];
};

/** How each email is triggered in real life: its state, then its request. */
const TRIGGERS: Record<EmailKind, { given: () => void; when: () => Promise<Response | unknown> }> = {
  estimate: {
    given: () => seedOrder({ status: 'draft', confirmed_at: null }),
    when: async () => call(customersApp, '/c1/send-estimates', { order_ids: [ORDER_ID] }),
  },
  invoice: { given: () => seedOrder(), when: async () => call(ordersApp, `/${ORDER_ID}/send-invoice`) },
  receipt: {
    given: () => (seedOrder(), pay(50)),
    when: async () => call(ordersApp, `/${ORDER_ID}/payments/${PAYMENT_ID}/receipt`),
  },
  warranty: {
    given: () => (seedOrder(), pay(113)),
    when: async () => call(ordersApp, `/${ORDER_ID}/warranty`),
  },
  cancellation_denied: {
    given: () => seedOrder({ status: 'awaiting_payment', cancel_requested_at: '2026-07-05T10:00:00.000Z' }),
    when: async () => call(ordersApp, `/${ORDER_ID}/cancel-request/resolve`, { accept: false }),
  },
  install_proposal: {
    given: () => (seedOrder({ status: 'ready' }), (db.tables.appointments = [])),
    when: async () => call(appointmentsApp, '/', { kind: 'installation', order_id: ORDER_ID, ...SLOT }),
  },
  install_reminder: { given: () => (seedOrder({ status: 'ready' }), seedVisit('installation')), when: () => runDailyEmailJobs(ENV) },
  install_cancelled: {
    given: () => (seedOrder({ status: 'ready' }), seedVisit('installation')),
    when: async () => call(appointmentsApp, '/a1', {}, 'DELETE'),
  },
  review_request: {
    given: () => {
      seedOrder({ status: 'installed', installed_at: new Date(Date.now() - 3 * 86_400_000).toISOString() });
      shop().google_review_url = 'https://example.com/review';
    },
    when: () => runDailyEmailJobs(ENV),
  },
  visit_booked: {
    given: () => (db.tables.appointments = []),
    when: async () => call(appointmentsApp, '/', { kind: 'estimate', customer_id: CUSTOMER_UUID, ...SLOT }),
  },
  visit_reminder: { given: () => seedVisit('estimate'), when: () => runDailyEmailJobs(ENV) },
  visit_cancelled: { given: () => seedVisit('estimate'), when: async () => call(appointmentsApp, '/a1', {}, 'DELETE') },
  lead_proposal: {
    given: () => {
      db.tables.leads = [{ id: LEAD_ID, first_name: 'Ada', last_name: 'One', email: 'ada@example.com', street: '', unit: '', city: '', province: '', postal_code: '', appointment_id: null, customer: { id: 'c1', deleted_at: null } }];
    },
    when: async () => call(leadsApp, `/${LEAD_ID}/propose`, SLOT),
  },
  staff_confirmed: {
    given: () => seedOrder({ status: 'sent', confirmed_at: null }),
    when: async () => call(publicApp, `/estimate/${TOKEN}/confirm`, { terms_accepted: true }),
  },
  staff_cancellation: {
    given: () => seedOrder({ status: 'awaiting_payment' }),
    when: async () => call(publicApp, `/estimate/${TOKEN}/cancel-request`),
  },
  staff_install_answer: {
    given: () => (seedOrder({ status: 'ready' }), seedVisit('installation', { status: 'proposed' })),
    when: async () => call(publicApp, `/appointment/${TOKEN}/confirm`),
  },
  staff_visit_answer: {
    given: () => seedVisit('estimate', { status: 'proposed' }),
    when: async () => call(publicApp, `/appointment/${TOKEN}/confirm`),
  },
  staff_lead: { given: () => {}, when: async () => call(leadIntakeApp, '/lead', FORM_PAYLOAD) },
};
const CUSTOMER_UUID = '44444444-4444-4444-8444-444444444441';
const ALL = Object.keys(EMAIL_KINDS) as EmailKind[];
const PER_ORDER = ALL.filter((k) => EMAIL_KINDS[k].perOrder);

describe('every email', () => {
  beforeEach(() => {
    db.tables.customers = [CUSTOMER, { ...CUSTOMER, id: CUSTOMER_UUID }];
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each(ALL)('%s goes out when nothing is switched off', async (kind) => {
    TRIGGERS[kind].given();
    await TRIGGERS[kind].when();
    expect(sent).toHaveLength(1);
  });

  it.each(ALL)('%s is not sent when the shop turned it off', async (kind) => {
    TRIGGERS[kind].given();
    shop().email_switches = { [kind]: false };
    await TRIGGERS[kind].when();
    expect(sent).toHaveLength(0);
  });

  it.each(PER_ORDER)('%s follows the order when it differs from the shop', async (kind) => {
    TRIGGERS[kind].given();
    stored().email_switches = { [kind]: false };
    await TRIGGERS[kind].when();
    expect(sent).toHaveLength(0);

    TRIGGERS[kind].given();
    shop().email_switches = { [kind]: false };
    stored().email_switches = { [kind]: true };
    await TRIGGERS[kind].when();
    expect(sent).toHaveLength(1);
  });
});

describe('what still happens when the email is off', () => {
  beforeEach(() => {
    db.tables.customers = [CUSTOMER, { ...CUSTOMER, id: CUSTOMER_UUID }];
  });
  /** Triggers an email that this order has switched off. */
  const trigger = async (kind: EmailKind) => {
    TRIGGERS[kind].given();
    stored().email_switches = { [kind]: false };
    return (await TRIGGERS[kind].when()) as Response;
  };

  it.each(['estimate', 'invoice', 'receipt', 'warranty'] as const)('the %s button is refused and nothing is marked sent', async (kind) => {
    const res = await trigger(kind);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('is turned off for F0307-126');
    expect(stored()).toMatchObject({ status: kind === 'estimate' ? 'draft' : 'in_progress', warranty_sent_at: null });
    expect((db.tables.payments ?? []).every((p) => p.receipt_sent_at === null)).toBe(true);
  });

  it('a payment that clears the balance is recorded, and the order says why no warranty went out', async () => {
    seedOrder({ email_switches: { warranty: false } });
    db.tables.payments = [];
    const res = await call(ordersApp, `/${ORDER_ID}/payments`, { amount: 113, paid_on: '2026-07-05', note: '' });
    expect(res.status).toBe(201);
    expect(sent).toHaveLength(0);
    expect(stored()).toMatchObject({ warranty_sent_at: null, warranty_starts_on: '2026-07-05' });
    expect(log()).toContain('Warranty not emailed — that email is turned off.');
  });

  it('an installation is booked, and the answer and the log say the customer was not emailed', async () => {
    const res = await trigger('install_proposal');
    expect(await res.json()).toMatchObject({ data: { status: 'proposed', customer_emailed: false } });
    expect(db.tables.appointments).toHaveLength(1);
    expect(log()[0]).toContain('Customer not emailed: that email is turned off.');
  });

  it('a denied cancellation closes, and a removed visit is gone', async () => {
    expect((await trigger('cancellation_denied')).status).toBe(200);
    expect(stored().cancel_requested_at).toBeNull();
    expect(log()).toContain('Cancellation request denied — customer not emailed, that email is turned off.');
    expect(await (await trigger('install_cancelled')).json()).toEqual({ data: { id: 'a1', customer_notified: false } });
    expect(db.tables.appointments).toHaveLength(0);
  });

  it('a proposed lead visit is booked and names no address', async () => {
    TRIGGERS.lead_proposal.given();
    shop().email_switches = { lead_proposal: false };
    const res = (await TRIGGERS.lead_proposal.when()) as Response;
    expect(await res.json()).toMatchObject({ emailed_to: null });
    expect(db.tables.appointments).toHaveLength(1);
  });

  it('a skipped reminder is not stamped, so it goes out once turned back on', async () => {
    TRIGGERS.install_reminder.given();
    shop().email_switches = { install_reminder: false };
    await runDailyEmailJobs(ENV);
    expect(db.tables.appointments[0].reminder_sent_at).toBeNull();
    shop().email_switches = {};
    await runDailyEmailJobs(ENV);
    expect(sent).toHaveLength(1);
  });
});
