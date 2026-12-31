// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Regression tests for the order lifecycle gaps the 2026-12-27 audit found.
 *
 * Each case walks an order through several real requests and then looks at
 * what is left, because these faults only showed between requests.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { createMemoryDb, type MemoryDb, type Row } from '../testing/memoryDb';

let db: MemoryDb;

vi.mock('../lib/supabase', () => ({ createSupabaseAdmin: () => db }));
// No network: every Resend call succeeds.
vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ id: 'email-1' }), { status: 200 }));
afterAll(() => vi.unstubAllGlobals());

import ordersApp from './orders';
import publicApp from './public';

const ENV = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'svc',
  RESEND_API_KEY: 'placeholder',
  APP_URL: 'http://localhost:5173',
  ENVIRONMENT: 'test',
};
const TOKEN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const CUSTOMER_A = '44444444-4444-4444-8444-444444444441';
const CUSTOMER_B = '44444444-4444-4444-8444-444444444442';
const TERMS = 'A 50% deposit is required. Custom blinds are non-refundable.';

/** A priced one-item order; `over` moves it to the stage a case needs. */
function order(over: Row = {}): Row {
  return {
    id: 'o1',
    order_number: 'F0307-126',
    customer_id: CUSTOMER_A,
    status: 'sent',
    order_date: '2026-07-03',
    expiry_date: '2099-01-01',
    discount_type: 'percent',
    discount_value: 0,
    subtotal: 100,
    discount_amount: 0,
    tax_rate: 0.13,
    tax_amount: 13,
    total: 113,
    sent_at: '2026-07-03T10:00:00.000Z',
    confirmed_at: null,
    installed_at: null,
    terms_snapshot: null,
    public_token: null,
    cancel_requested_at: null,
    cancel_request_note: '',
    accepted_revision_id: null,
    ...over,
  };
}

const post = (app: typeof ordersApp | typeof publicApp, path: string, body: unknown = {}, method = 'POST') =>
  app.request(
    path,
    { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    ENV
  );
const stored = () => db.tables.orders.find((o) => o.id === 'o1')!;

beforeEach(() => {
  db = createMemoryDb({
    company_settings: [
      { id: 1, company_name: 'Blinds Nisa', email: 'shop@example.com', terms_and_conditions: TERMS, default_expiry_days: 14 },
    ],
    customers: [
      { id: CUSTOMER_A, first_name: 'Ada', last_name: 'One', email: 'ada@example.com' },
      { id: CUSTOMER_B, first_name: 'Ben', last_name: 'Two', email: 'ben@example.com' },
    ],
    line_items: [
      { id: 'l1', uid: '99999999-9999-4999-8999-999999999991', order_id: 'o1', item_type: 'custom', title: 'Valance', description: '', position: 0, quantity: 1, unit_price: 100, line_total: 100, hidden: false, addons: [], attributes: {} },
    ],
  });
});

describe('moving a paid order back below Awaiting Payment', () => {
  const ET_PAYMENT = '77777777-7777-4777-8777-777777777771';
  const CASH_PAYMENT = '77777777-7777-4777-8777-777777777772';
  const BOTH = [ET_PAYMENT, CASH_PAYMENT];
  const messages = () => (db.tables.order_logs ?? []).map((l) => String(l.message));

  beforeEach(() => {
    db.tables.orders = [order({ status: 'in_progress', confirmed_at: '2026-07-04T10:00:00.000Z' })];
    db.tables.payments = [
      { id: ET_PAYMENT, order_id: 'o1', amount: 56.5, paid_on: '2026-07-04', note: 'e-Transfer from Ada One' },
      { id: CASH_PAYMENT, order_id: 'o1', amount: 20, paid_on: '2026-07-05', note: 'cash' },
    ];
    db.tables.etransfers = [
      { id: 'et1', status: 'applied', order_id: 'o1', payment_id: ET_PAYMENT, amount: 56.5, sender: 'Ada One' },
    ];
  });

  it.each(['/o1/status', '/o1/revert'])('%s changes nothing until staff accept losing the payments', async (path) => {
    for (const to of ['sent', 'draft']) {
      const res = await post(ordersApp, path, { to });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'payments_recorded' });
    }
    expect(stored()).toMatchObject({ status: 'in_progress', confirmed_at: '2026-07-04T10:00:00.000Z' });
    expect(db.tables.payments).toHaveLength(2);
  });

  it.each(['/o1/status', '/o1/revert'])('%s takes them off, returns the e-Transfer, and moves the order', async (path) => {
    expect((await post(ordersApp, path, { to: 'sent', remove_payments: BOTH })).status).toBe(200);
    expect(stored()).toMatchObject({ status: 'sent', confirmed_at: null });
    expect(db.tables.payments).toEqual([]);
    // Pending again, and it remembers the order it came off.
    expect(db.tables.etransfers[0]).toMatchObject({ status: 'pending', payment_id: null, order_id: 'o1' });
  });

  it('writes each payment to the activity log, so cash can be entered again', async () => {
    await post(ordersApp, '/o1/status', { to: 'sent', remove_payments: BOTH });
    expect(messages()).toContain(
      'Payment of $56.50 (2026-07-04) taken off: the order is no longer confirmed. The e-Transfer from Ada One is back in the pending list.'
    );
    expect(messages()).toContain(
      'Payment of $20.00 (2026-07-05, "cash") taken off: the order is no longer confirmed. It was entered by hand, so enter it again if the money is kept.'
    );
  });

  it('refuses when a payment arrived that staff were not shown', async () => {
    const res = await post(ordersApp, '/o1/status', { to: 'sent', remove_payments: [ET_PAYMENT] });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'payments_changed' });
    expect(db.tables.payments).toHaveLength(2);
    expect(stored().status).toBe('in_progress');
  });

  it.each(['payments.select', 'etransfers.select', 'payments.delete'])('leaves the order where it is when %s fails', async (op) => {
    db.failures[op] = { message: 'database unavailable' };
    expect((await post(ordersApp, '/o1/status', { to: 'sent', remove_payments: BOTH })).status).toBe(500);
    expect(stored()).toMatchObject({ status: 'in_progress', confirmed_at: '2026-07-04T10:00:00.000Z' });
    expect(db.tables.payments).toHaveLength(2);
    expect(db.tables.etransfers[0]).toMatchObject({ status: 'applied', payment_id: ET_PAYMENT });
  });

  it('stops half way when one payment cannot be removed, and the same request finishes the job', async () => {
    let deletes = 0;
    Object.defineProperty(db.failures, 'payments.delete', {
      configurable: true,
      get: () => (++deletes === 2 ? { message: 'database unavailable' } : undefined),
    });
    expect((await post(ordersApp, '/o1/status', { to: 'sent', remove_payments: BOTH })).status).toBe(500);
    expect(stored().status).toBe('in_progress');
    expect(db.tables.payments.map((p) => p.id)).toEqual([CASH_PAYMENT]);

    expect((await post(ordersApp, '/o1/status', { to: 'sent', remove_payments: BOTH })).status).toBe(200);
    expect(stored().status).toBe('sent');
    expect(db.tables.payments).toEqual([]);
  });

  it('keeps the payments when a paid order moves between confirmed stages', async () => {
    expect((await post(ordersApp, '/o1/status', { to: 'awaiting_payment' })).status).toBe(200);
    expect(db.tables.payments).toHaveLength(2);
  });

  it('needs no acceptance when nothing was paid', async () => {
    db.tables.payments = [];
    expect((await post(ordersApp, '/o1/status', { to: 'sent' })).status).toBe(200);
  });

  it('does not bring a dismissed transfer back when the order is deleted later', async () => {
    db.tables.etransfers = [{ id: 'et1', status: 'dismissed', order_id: 'o1', payment_id: null }];
    expect((await post(ordersApp, '/o1', {}, 'DELETE')).status).toBe(200);
    expect(db.tables.etransfers[0].status).toBe('dismissed');
  });
});

describe('terms on an estimate handed over by link', () => {
  it('shows the customer the shop terms when the link was copied instead of emailed', async () => {
    db.tables.orders = [order({ status: 'draft', sent_at: null })];
    expect((await post(ordersApp, '/o1/status', { to: 'sent' })).status).toBe(200);
    const minted = (await (await post(ordersApp, '/o1/public-token')).json()) as { data: { public_token: string } };

    const res = await publicApp.request(`/estimate/${minted.data.public_token}`, {}, ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { terms: string } };

    expect(body.data.terms).toBe(TERMS);
  });

  it.each(['mark-sent', 'confirm'])('freezes the terms on a draft through /%s too', async (route) => {
    db.tables.orders = [order({ status: 'draft', sent_at: null })];
    expect((await post(ordersApp, `/o1/${route}`)).status).toBe(200);
    expect(stored().terms_snapshot).toBe(TERMS);
    expect(db.tables.order_revisions[0].snapshot.terms).toBe(TERMS);
  });

  it('never replaces terms already frozen, nor adds them to an order past draft', async () => {
    db.tables.orders = [order({ status: 'draft', sent_at: null, terms_snapshot: 'Older terms' })];
    expect((await post(ordersApp, '/o1/status', { to: 'sent' })).status).toBe(200);
    expect(stored().terms_snapshot).toBe('Older terms');

    db.tables.orders = [order({ status: 'awaiting_payment', confirmed_at: '2026-07-04T10:00:00.000Z' })];
    expect((await post(ordersApp, '/o1/status', { to: 'in_progress' })).status).toBe(200);
    expect(stored().terms_snapshot).toBeNull();
  });
});

describe('reversing a confirmation', () => {
  beforeEach(() => {
    db.tables.orders = [
      order({
        status: 'awaiting_payment',
        confirmed_at: '2026-07-04T10:00:00.000Z',
        public_token: TOKEN,
        accepted_revision_id: 'rev1',
        cancel_requested_at: '2026-07-05T10:00:00.000Z',
        cancel_request_note: 'Changed my mind',
      }),
    ];
  });

  it('closes the open cancellation request, so a later confirmation starts clean', async () => {
    expect((await post(ordersApp, '/o1/status', { to: 'sent' })).status).toBe(200);
    expect((await post(publicApp, `/estimate/${TOKEN}/confirm`)).status).toBe(200);

    // The customer asks to cancel the NEW confirmation.
    const res = await post(publicApp, `/estimate/${TOKEN}/cancel-request`, { note: 'Really cancel' });

    expect(res.status).toBe(200);
  });

  it('forgets which version the customer had accepted', async () => {
    expect((await post(ordersApp, '/o1/status', { to: 'sent' })).status).toBe(200);

    expect(stored().accepted_revision_id).toBeNull();
  });
});

describe('changing the customer on an order', () => {
  it('moves the booked installation visit to the new customer', async () => {
    db.tables.orders = [order({ status: 'ready', confirmed_at: '2026-07-04T10:00:00.000Z' })];
    db.tables.appointments = [
      { id: 'a1', order_id: 'o1', customer_id: CUSTOMER_A, public_token: TOKEN, kind: 'installation', status: 'confirmed', appointment_date: '2099-01-05', appointment_time: '09:00:00' },
    ];

    const res = await post(
      ordersApp,
      '/o1',
      {
        customer_id: CUSTOMER_B,
        order_date: '2026-07-03',
        expiry_date: '2099-01-01',
        discount_type: 'percent',
        discount_value: 0,
        line_items: [{ item_type: 'custom', uid: '99999999-9999-4999-8999-999999999991', title: 'Valance', description: '', quantity: 1, unit_price: 100 }],
      },
      'PUT'
    );
    expect(res.status).toBe(200);
    expect(stored().customer_id).toBe(CUSTOMER_B);

    expect(db.tables.appointments[0]).toMatchObject({ customer_id: CUSTOMER_B, status: 'confirmed', appointment_date: '2099-01-05' });
    // The previous customer's visit link must stop working.
    expect(db.tables.appointments[0].public_token).not.toBe(TOKEN);
    expect(db.tables.order_logs.map((l) => l.message).join('\n')).toContain('Installation visit on 2099-01-05 moved to the new customer');
  });
});

describe('order numbers', () => {
  it('still creates an order after half a busy day was deleted', async () => {
    // Eleven orders were made on 2026-07-03, then the first five deleted:
    // the count says 6, so the route tries 7 to 11, and all five are taken.
    db.tables.orders = [6, 7, 8, 9, 10, 11].map((n) =>
      order({ id: `x${n}`, order_number: `F0307-${n}26` })
    );

    const res = await post(ordersApp, '/', {
      customer_id: CUSTOMER_A,
      order_date: '2026-07-03',
      expiry_date: '2026-07-17',
      discount_type: 'percent',
      discount_value: 0,
      line_items: [],
    });

    expect(res.status).toBe(201);
    expect(((await res.json()) as { data: { order_number: string } }).data.order_number).toBe('F0307-1226');
  });
});

describe('what the customer page shows', () => {
  it('serves a zero balance as exactly 0 once an order is paid in instalments', async () => {
    db.tables.orders = [order({ status: 'in_progress', public_token: TOKEN, total: 100.3 })];
    db.tables.payments = [33.5, 33.4, 33.4].map((amount, i) => ({ id: `p${i}`, order_id: 'o1', amount, paid_on: '2026-07-04' }));

    const res = await publicApp.request(`/estimate/${TOKEN}`, {}, ENV);
    expect(res.status).toBe(200);

    expect(((await res.json()) as { data: { balance: number } }).data.balance).toBe(0);
  });
});

describe('staff notifications page', () => {
  it('raises an alert when the customer asks to cancel, and another when they take it back', async () => {
    db.tables.orders = [order({ status: 'awaiting_payment', confirmed_at: '2026-07-04T10:00:00.000Z', public_token: TOKEN })];

    expect((await post(publicApp, `/estimate/${TOKEN}/cancel-request`)).status).toBe(200);

    expect(db.tables.notifications).toMatchObject([
      { kind: 'cancel_requested', order_id: 'o1', order_number: 'F0307-126', customer_name: 'Ada One' },
    ]);

    expect((await post(publicApp, `/estimate/${TOKEN}/cancel-withdraw`)).status).toBe(200);
    expect(db.tables.notifications.map((n) => n.kind)).toEqual(['cancel_requested', 'cancel_withdrawn']);
  });
});

describe('deleting the payment that had settled an order', () => {
  beforeEach(() => {
    db.tables.orders = [
      order({ status: 'installed', confirmed_at: '2026-07-04T10:00:00.000Z', warranty_starts_on: '2026-07-10', warranty_sent_at: '2026-07-10T15:00:00.000Z' }),
    ];
    db.tables.payments = [
      { id: 'p1', order_id: 'o1', amount: 56.5, paid_on: '2026-07-04' },
      { id: 'p2', order_id: 'o1', amount: 56.5, paid_on: '2026-07-10' },
    ];
  });

  it('withdraws the warranty dates once money is owed again', async () => {
    expect((await post(ordersApp, '/o1/payments/p2', {}, 'DELETE')).status).toBe(200);
    expect(stored()).toMatchObject({ warranty_starts_on: null, warranty_sent_at: null });
    expect(db.tables.order_logs.map((l) => l.message).join('\n')).toContain('Warranty withdrawn');
  });

  it('withdraws them when the order moves back to an estimate and loses its payments', async () => {
    const ids = ['77777777-7777-4777-8777-777777777771', '77777777-7777-4777-8777-777777777772'];
    db.tables.payments = db.tables.payments.map((p, i) => ({ ...p, id: ids[i] }));
    expect((await post(ordersApp, '/o1/status', { to: 'sent', remove_payments: ids })).status).toBe(200);
    expect(stored()).toMatchObject({ status: 'sent', warranty_starts_on: null, warranty_sent_at: null });
  });

  it('keeps them when the order is still paid in full', async () => {
    db.tables.payments.push({ id: 'p3', order_id: 'o1', amount: 56.5, paid_on: '2026-07-11' });
    expect((await post(ordersApp, '/o1/payments/p3', {}, 'DELETE')).status).toBe(200);
    expect(stored().warranty_starts_on).toBe('2026-07-10');
  });
});
