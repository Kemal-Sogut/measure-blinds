// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Route-level integration tests for the orders module, exercising the
 * real Hono app with a scripted fake Supabase client (network is
 * unavailable in CI). Pins the critical behaviors:
 *   - POST computes totals server-side from catalog prices
 *   - POST retries the order number on a 23505 unique violation
 *   - client-supplied prices on blind items are rejected (strict schema)
 *   - bulk line-item inserts use a uniform column set (PostgREST rule)
 *   - /payments/:paymentId/receipt guards (404 foreign payment, 400 no
 *     email) and stamps receipt_sent_at ONLY after a successful send
 *   - the warranty certificate is emailed automatically when a payment
 *     clears the balance, exactly once, and a failed warranty send never
 *     turns the recorded payment into a failed request
 *   - /warranty (manual resend) guards: 409 while money is owed, 400 no
 *     email, 502 on provider rejection, resend allowed once stamped
 *   - customer change requests: the list includes resolved rows, and
 *     resolving one stamps resolved_at, logs it, and distinguishes
 *     "already resolved" (409) from "not this order's" (404)
 *   - DELETE /:id releases the order's applied e-Transfers back to the
 *     pending inbox BEFORE the row goes (the FK would null the link
 *     away), and re-applies them if the delete itself fails
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { inflateSync } from 'node:zlib';

/** Rows returned by table, keyed for the fake client. */
interface FakeDb {
  responses: Record<string, unknown[]>;
  /** Queue of insert results for the orders table (per attempt) */
  orderInsertResults: Array<{ data?: unknown; error?: { code: string; message: string } }>;
  calls: string[];
  /** Captured insert payloads keyed by table name */
  insertPayloads: Record<string, unknown[]>;
  /** Captured update payloads keyed by table name */
  updatePayloads: Record<string, unknown[]>;
  /**
   * Errors to return for a `table.op` pair instead of rows — the only
   * way to script a failing DELETE/UPDATE (insert failures have their
   * own queue). Lets a test drive the compensation path a route takes
   * when the database rejects a write.
   */
  opErrors: Record<string, { code?: string; message: string }>;
  /** Every filter call as [table, method, args] — lets a test prove WHICH row a route asked for. */
  filters: Array<[string, string, unknown[]]>;
  /** Every `sb.rpc(name, args)` call, in order. */
  rpcCalls: Array<{ name: string; args: Record<string, unknown> }>;
}

const db: FakeDb = {
  responses: {},
  orderInsertResults: [],
  calls: [],
  insertPayloads: {},
  updatePayloads: {},
  opErrors: {},
  filters: [],
  rpcCalls: [],
};

/**
 * Minimal thenable query builder that mimics the supabase-js chain.
 * Every chained method returns `this`; awaiting resolves a scripted
 * response for the table/op pair.
 */
function makeBuilder(table: string) {
  const state = { table, op: 'select', head: false };
  const builder: Record<string, unknown> = {};
  const chain = (name: string) =>
    ((...args: unknown[]) => {
      if (['insert', 'update', 'delete'].includes(name)) state.op = name;
      if (name === 'insert') {
        (db.insertPayloads[state.table] ??= []).push(args[0]);
      }
      if (name === 'update') {
        (db.updatePayloads[state.table] ??= []).push(args[0]);
      }
      if (['eq', 'neq', 'in', 'is', 'gte', 'lt', 'or'].includes(name)) db.filters.push([state.table, name, args]);
      return builder;
    }) as unknown;
  for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'in', 'is', 'lt', 'gte', 'lte', 'or', 'ilike', 'order', 'limit', 'range']) {
    builder[m] = chain(m);
  }
  const resolve = () => {
    db.calls.push(`${state.table}.${state.op}`);
    if (state.table === 'orders' && state.op === 'insert') {
      const next = db.orderInsertResults.shift() ?? { data: null, error: { code: 'XX', message: 'exhausted' } };
      return { data: next.data ?? null, error: next.error ?? null, count: null };
    }
    const key = `${state.table}.${state.op}`;
    const failure = db.opErrors[key];
    if (failure) return { data: null, error: failure, count: null };
    const rows = db.responses[key] ?? [];
    return { data: rows, error: null, count: rows.length };
  };
  builder.single = async () => {
    const r = resolve();
    return { data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: r.error };
  };
  builder.maybeSingle = builder.single;
  // select with head:true count support
  (builder.select as unknown) = (_cols?: string, opts?: { count?: string; head?: boolean }) => {
    if (opts?.head) state.head = true;
    return builder;
  };
  (builder as { then: unknown }).then = (onFulfilled: (v: unknown) => unknown) => {
    const r = resolve();
    return Promise.resolve(
      onFulfilled({
        data: r.data,
        error: r.error,
        count: state.head ? ((db.responses[`${state.table}.count`]?.[0] as number) ?? 0) : null,
      })
    );
  };
  return builder;
}

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: () => ({
    from: (table: string) => makeBuilder(table),
    /**
     * Scripted `rpc`. A save is ALSO mirrored into the capture slots the
     * old three-call save filled (`updatePayloads.orders`,
     * `insertPayloads.line_items`), so every existing assertion about
     * what a PUT wrote keeps reading the same place. Script a failure
     * with `db.opErrors['rpc.<name>']`.
     */
    rpc: async (name: string, args: Record<string, unknown>) => {
      db.calls.push(`rpc.${name}`);
      db.rpcCalls.push({ name, args });
      if (name === 'save_order_with_items') {
        (db.updatePayloads.orders ??= []).push(args.p_fields);
        (db.insertPayloads.line_items ??= []).push(args.p_items);
      }
      const failure = db.opErrors[`rpc.${name}`];
      return failure ? { data: null, error: failure } : { data: 1, error: null };
    },
  }),
}));
// The auth test loads the real Worker entry (`../index`) to prove the
// route sits behind `/api/*`'s JWT check. Its inbox sync imports
// `cloudflare:sockets`, which only exists inside workerd.
vi.mock('../lib/inbox/titanConnect', () => ({ openTitanSource: vi.fn() }));

import ordersApp from './orders';
// The lock fixtures below fingerprint their rows with the SAME functions
// the Worker uses, so a test row and the payload that edits it agree by
// construction rather than by a hand-copied string.
import { pricingFingerprint } from '../lib/priceLock';
import { lockInputFromRow } from '../lib/priceLockStore';
import { buildPublicQuote } from '../lib/publicQuote';
import { torontoDateISO } from '../lib/timeText';

/** Standard env bindings for app.request. */
const ENV = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'svc',
  RESEND_API_KEY: 'not-a-real-key',
  APP_URL: 'http://localhost:5173',
  ENVIRONMENT: 'test',
};

const MATERIAL = { id: '11111111-1111-4111-8111-111111111111', name: 'Blackout White', price_per_sqm: 55 };
const CASSETTE = { id: '22222222-2222-4222-8222-222222222222', name: 'Standard', price: 20, price_basis: 'per_m', active: true };
const CONTROL = { id: '33333333-3333-4333-8333-333333333333', name: 'Chain', price: 0, price_basis: 'per_panel', active: true };
// Priced at 0, mirroring the production seed, so every pre-existing money
// assertion in this file still holds. The priced case is exercised below.
const BOTTOM_RAIL = { id: '55555555-5555-4555-8555-555555555555', name: 'Regular', price: 0, price_basis: 'per_m', active: true };
// Curtains catalogs. Both carry non-identity values so a test that
// accidentally priced with the fallbacks would show a different number.
const PLEAT = { id: '66666666-6666-4666-8666-666666666666', name: 'Pinch', multiplier: 2.5 };
const INSTALL = { id: '77777777-7777-4777-8777-777777777777', name: 'Rod', price: 45, price_basis: 'per_unit', active: true };

/** The two blind types the fixtures below are scoped to. */
const TYPE_ROLLER = { id: '88888888-8888-4888-8888-888888888881', name: 'Roller' };
const TYPE_CURTAINS = { id: '88888888-8888-4888-8888-888888888882', name: 'Curtains' };

/**
 * Scoping rows reproducing migration 35's backfill for these fixtures:
 * Roller takes a cassette, a rail and a control; Curtains takes a control
 * and an installation option and nothing else. Which slots a type uses is
 * DATA now, so without these every blind item would be unconstrained.
 */
function scopingRows(): Record<string, unknown[]> {
  return {
    'blind_types.select': [TYPE_ROLLER, TYPE_CURTAINS],
    'cassette_option_blind_types.select': [
      { cassette_option_id: CASSETTE.id, blind_type_id: TYPE_ROLLER.id },
    ],
    'bottom_rail_option_blind_types.select': [
      { bottom_rail_option_id: BOTTOM_RAIL.id, blind_type_id: TYPE_ROLLER.id },
    ],
    'control_option_blind_types.select': [
      { control_option_id: CONTROL.id, blind_type_id: TYPE_ROLLER.id },
      { control_option_id: CONTROL.id, blind_type_id: TYPE_CURTAINS.id },
    ],
    'installation_option_blind_types.select': [
      { installation_option_id: INSTALL.id, blind_type_id: TYPE_CURTAINS.id },
    ],
  };
}

/** Valid create payload used across tests. */
function payload() {
  return {
    customer_id: '44444444-4444-4444-8444-444444444444',
    order_date: '2026-07-03',
    expiry_date: '2026-07-17',
    discount_type: 'percent',
    discount_value: 10,
    line_items: [
      {
        item_type: 'blind',
        room_name: 'Living Room',
        blinds_type: 'Roller',
        panels: [70, 70],
        height_cm: 200,
        material_id: MATERIAL.id,
        cassette_id: CASSETTE.id,
        bottom_rail_id: BOTTOM_RAIL.id,
        control_id: CONTROL.id,
        quantity: 2,
      },
      { item_type: 'preset', description: 'Installation', quantity: 1, unit_price: 25 },
    ],
  };
}

beforeEach(() => {
  db.calls = [];
  db.orderInsertResults = [];
  db.insertPayloads = {};
  db.updatePayloads = {};
  db.opErrors = {};
  db.filters = [];
  db.rpcCalls = [];
  db.responses = {
    'materials.select': [MATERIAL],
    'cassette_options.select': [CASSETTE],
    'bottom_rail_options.select': [BOTTOM_RAIL],
    'control_options.select': [CONTROL],
    'installation_options.select': [INSTALL],
    'company_settings.select': [{ default_expiry_days: 14 }],
    'orders.count': [0],
    'line_items.insert': [{}],
    'orders.select': [],
    ...scopingRows(),
  };
});

describe('POST /api/orders', () => {
  it('computes totals server-side (subtotal 389 → total 395.61)', async () => {
    db.orderInsertResults = [{ data: { id: 'e1', subtotal: 0 } }];
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(payload()),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(201);
    // material 154 + cassette 28 + control 0 = 182/blind ×2 = 364 + 25 = 389
    const orderRow = db.insertPayloads['orders']?.[0] as Record<string, number>;
    expect(orderRow.subtotal).toBe(389);
    expect(orderRow.discount_amount).toBe(38.9);
    expect(orderRow.taxable_amount).toBe(350.1);
    expect(orderRow.tax_amount).toBe(45.51);
    expect(orderRow.total).toBe(395.61);
    expect(db.calls).toContain('line_items.insert');
  });

  it('retries the order number on a 23505 unique violation', async () => {
    db.orderInsertResults = [
      { error: { code: '23505', message: 'duplicate key value violates unique constraint' } },
      { data: { id: 'e2' } },
    ];
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(payload()),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(201);
    const inserts = db.calls.filter((c) => c === 'orders.insert');
    expect(inserts.length).toBe(2);
  });

  it('fails after a non-unique-violation insert error', async () => {
    db.orderInsertResults = [{ error: { code: '23503', message: 'fk violation' } }];
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(payload()),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(500);
  });

  it('rejects client-supplied prices on blind items (strict schema)', async () => {
    const bad = payload();
    (bad.line_items[0] as Record<string, unknown>).unit_price = 0.01;
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(bad),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(400);
    expect(db.calls).not.toContain('orders.insert');
  });

  it('rejects a price smuggled inside attributes', async () => {
    // The payload schema accepts `attributes` loosely (z.record), so this
    // is caught by the SECOND gate: the blind type's own strict schema,
    // re-parsed in resolveLineItems. Without it a client could write an
    // arbitrary money field into the jsonb column.
    const bad = payload();
    (bad.line_items[0] as Record<string, unknown>).attributes = { unit_price: 1 };
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(bad),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(400);
    expect(db.calls).not.toContain('orders.insert');
    // Proves WHICH gate fired: the payload schema now accepts `attributes`
    // as a loose record, so this message can only come from the per-type
    // re-parse. Without this assertion the test would still pass if the
    // second gate were deleted and the first happened to reject.
    expect(((await res.json()) as { error: string }).error).toContain('does not accept those options');
  });

  it('rejects an attribute key the blind type has not declared', async () => {
    // Roller declares no attributes, so a Shutter-shaped field is not
    // merely ignored — it is refused, which is what keeps the stored blob
    // in step with the type that owns it.
    const bad = payload();
    (bad.line_items[0] as Record<string, unknown>).attributes = { louvre_mm: 63 };
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(bad),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(400);
    expect(db.calls).not.toContain('orders.insert');
    expect(((await res.json()) as { error: string }).error).toContain('Roller does not accept those options');
  });

  it('defaults attributes to {} on every row when the client omits them', async () => {
    db.orderInsertResults = [{ data: { id: 'e4' } }];
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(payload()), // blind + preset, neither sends attributes
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    for (const r of rows) expect(r.attributes).toEqual({});
  });

  it('gives every line-item row an identical column set (PostgREST bulk-insert rule)', async () => {
    // PostgREST unifies keys across bulk-inserted rows and NULL-fills
    // gaps, which violates not-null defaults — regression for the bug
    // found by the live E2E (missing `description` on blind rows).
    db.orderInsertResults = [{ data: { id: 'e3' } }];
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(payload()), // blind + preset together
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(Array.isArray(rows) && rows.length === 2).toBe(true);
    const keySets = rows.map((r) => Object.keys(r).sort().join(','));
    expect(keySets[0]).toBe(keySets[1]);
    // and the not-null-default columns are explicitly present
    for (const r of rows) {
      expect(r).toHaveProperty('description');
      expect(r).toHaveProperty('room_name');
      expect(r).toHaveProperty('panels');
    }
  });

  it('rejects expiry before order date', async () => {
    const bad = { ...payload(), expiry_date: '2026-07-01' };
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(bad),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(400);
  });

  it('snapshots the bottom rail name and price onto the line item', async () => {
    db.orderInsertResults = [{ data: { id: 'e1', subtotal: 0 } }];
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(payload()),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    const blind = rows.find((r) => r.item_type === 'blind')!;
    expect(blind.bottom_rail_id).toBe(BOTTOM_RAIL.id);
    expect(blind.bottom_rail_name).toBe('Regular');
    expect(blind.bottom_rail_price_per_m).toBe(0);
    // Preset rows must carry the SAME column set with null values — a
    // missing key here lets PostgREST NULL-fill and break the insert.
    const preset = rows.find((r) => r.item_type === 'preset')!;
    expect(preset).toHaveProperty('bottom_rail_id', null);
    expect(preset).toHaveProperty('bottom_rail_name', null);
    expect(preset).toHaveProperty('bottom_rail_price_per_m', null);
  });

  it('adds the bottom rail to the unit price at its catalog rate', async () => {
    // 140cm of width at $15/m = $21 per blind, ×2 blinds = $42 over the
    // 389 baseline asserted above.
    db.responses['bottom_rail_options.select'] = [{ ...BOTTOM_RAIL, price: 15 }];
    db.orderInsertResults = [{ data: { id: 'e1', subtotal: 0 } }];
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(payload()),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(201);
    const orderRow = db.insertPayloads['orders']?.[0] as Record<string, number>;
    expect(orderRow.subtotal).toBe(431);
  });

  it('rejects a client-supplied bottom rail price with 400 and inserts nothing', async () => {
    const bad = payload();
    (bad.line_items[0] as Record<string, unknown>).bottom_rail_price_per_m = 0;
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(bad),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(400);
    expect(db.calls).not.toContain('line_items.insert');
  });

  it('saves a draft blind with no bottom rail chosen at $0', async () => {
    db.orderInsertResults = [{ data: { id: 'br1' } }];
    const draft = payload();
    delete (draft.line_items[0] as Record<string, unknown>).bottom_rail_id;
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(draft),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(rows[0].bottom_rail_name).toBeNull();
    expect(rows[0].line_total).toBe(0);
  });

  it('refuses a sent order edited to have no bottom rail, and writes nothing', async () => {
    const future = torontoDateISO(14);
    db.responses['orders.select'] = [{ id: 'br2', status: 'sent', expiry_date: future, line_items: [] }];
    const p = payload() as unknown as { line_items: Record<string, unknown>[]; order_date: string; expiry_date: string };
    p.order_date = torontoDateISO();
    p.expiry_date = future;
    p.line_items[0].bottom_rail_id = null;
    const res = await ordersApp.request('/br2', {
      method: 'PUT',
      body: JSON.stringify(p),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'Item 1 (Living Room): choose a bottom rail.' });
    expect(db.calls).not.toContain('line_items.delete');
  });

  it('fails clearly when the chosen bottom rail was deleted mid-edit', async () => {
    db.responses['bottom_rail_options.select'] = [];
    db.orderInsertResults = [{ data: { id: 'e1', subtotal: 0 } }];
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(payload()),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: 'Selected bottom rail option no longer exists.',
    });
  });

  it('refuses to price with a basis this build does not know, naming the option', async () => {
    // Read from the catalog row as text: a cast would have priced this
    // as NaN. Parsed, it is a readable 400 and nothing is written.
    db.responses['cassette_options.select'] = [{ ...CASSETTE, price_basis: 'per_yard' }];
    db.orderInsertResults = [{ data: { id: 'e1', subtotal: 0 } }];
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(payload()),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: '"Standard" has a price basis this version cannot charge.',
    });
    expect(db.calls).not.toContain('line_items.insert');
  });

  it('excludes hidden items from the totals but still stores them', async () => {
    db.orderInsertResults = [{ data: { id: 'e1', subtotal: 0 } }];
    const body = payload();
    body.discount_type = 'fixed';
    body.discount_value = 0;
    // The preset row (25) is hidden; only the two blinds (364) count.
    (body.line_items[1] as Record<string, unknown>).hidden = true;
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(201);
    const orderRow = db.insertPayloads['orders']?.[0] as Record<string, number>;
    expect(orderRow.subtotal).toBe(364);
    // The hidden row is still inserted, still priced, and carries a uid.
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    expect(rows[1].hidden).toBe(true);
    expect(rows[1].line_total).toBe(25);
    expect(typeof rows[1].uid).toBe('string');
    // Uniform column set (PostgREST bulk-insert rule).
    expect(Object.keys(rows[0]).sort()).toEqual(Object.keys(rows[1]).sort());
  });

  it('keeps a client-supplied uid so visibility can be diffed later', async () => {
    db.orderInsertResults = [{ data: { id: 'e1', subtotal: 0 } }];
    const body = payload();
    const uid = '99999999-9999-4999-8999-999999999999';
    (body.line_items[0] as Record<string, unknown>).uid = uid;
    const res = await ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(rows[0].uid).toBe(uid);
  });
});

describe('POST /api/orders/:id/mark-sent', () => {
  /**
   * Status-only draft → sent. The whole point of this route is that it
   * NEVER emails, so every case asserts Resend was not called: the
   * "Estimate Ready" email belongs to the customer-scoped send alone.
   */
  const markSentOrder = (over: Record<string, unknown> = {}) => ({
    id: 'e7',
    status: 'draft',
    // Relative, not hardcoded — a fixed date would turn this into a time bomb.
    expiry_date: torontoDateISO(14),
    ...over,
  });

  /** Runs `fn` with Resend intercepted; resolves to the calls it made. */
  async function withResendSpy(fn: () => Promise<void>): Promise<number> {
    let hits = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes('api.resend.com')) {
        hits += 1;
        return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
      }
      return realFetch(url as never, init as never);
    }) as typeof fetch;
    try {
      await fn();
    } finally {
      globalThis.fetch = realFetch;
    }
    return hits;
  }

  it('moves a draft order to sent WITHOUT emailing the customer', async () => {
    db.responses['orders.select'] = [markSentOrder()];
    const hits = await withResendSpy(async () => {
      const res = await ordersApp.request('/e7/mark-sent', { method: 'POST' }, ENV);
      expect(res.status).toBe(200);
    });
    expect(hits).toBe(0); // no "Estimate Ready" email
    expect(db.calls).toContain('orders.update');
    const logs = db.insertPayloads['order_logs'] as Array<{ message: string }>;
    expect(logs?.[0]?.message).toBe('Marked as sent (no email).');
  });

  it('409 once the order is confirmed', async () => {
    db.responses['orders.select'] = [markSentOrder({ status: 'awaiting_payment' })];
    const hits = await withResendSpy(async () => {
      const res = await ordersApp.request('/e7/mark-sent', { method: 'POST' }, ENV);
      expect(res.status).toBe(409);
    });
    expect(hits).toBe(0);
    expect(db.calls).not.toContain('orders.update');
  });

  it('400 when the estimate validity date has lapsed', async () => {
    db.responses['orders.select'] = [markSentOrder({ expiry_date: '2020-01-01' })];
    const hits = await withResendSpy(async () => {
      const res = await ordersApp.request('/e7/mark-sent', { method: 'POST' }, ENV);
      expect(res.status).toBe(400);
    });
    expect(hits).toBe(0);
    expect(db.calls).not.toContain('orders.update');
  });

  it('404 for a missing order', async () => {
    db.responses['orders.select'] = [];
    const res = await ordersApp.request('/nope/mark-sent', { method: 'POST' }, ENV);
    expect(res.status).toBe(404);
  });
});

describe('POST /api/orders/:id/revert', () => {
  it('reverts to an earlier stage and writes the update', async () => {
    db.responses['orders.select'] = [{ id: 'e1', status: 'in_progress' }];
    const res = await ordersApp.request('/e1/revert', {
      method: 'POST',
      body: JSON.stringify({ to: 'sent' }),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(200);
    expect(db.calls).toContain('orders.update');
  });

  it('409 when the target is not an earlier stage', async () => {
    db.responses['orders.select'] = [{ id: 'e1', status: 'sent' }];
    const res = await ordersApp.request('/e1/revert', {
      method: 'POST',
      body: JSON.stringify({ to: 'ready' }),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
    expect(res.status).toBe(409);
  });
});

describe('POST /api/orders/:id/status', () => {
  /**
   * The manual override: any stage from any stage. Every case asserts on
   * the captured `orders.update` payload, because the whole point of the
   * route is that stage timestamps end up agreeing with the new status.
   */
  const setStatus = (id: string, to: string) =>
    ordersApp.request(
      `/${id}/status`,
      { method: 'POST', body: JSON.stringify({ to }), headers: { 'Content-Type': 'application/json' } },
      ENV
    );

  /** The single orders.update payload the route wrote. */
  const orderUpdate = () =>
    (db.updatePayloads['orders'] as Array<Record<string, unknown>>)[0];

  it('jumping draft → installed stamps every passed stage', async () => {
    db.responses['orders.select'] = [
      { id: 's1', status: 'draft', sent_at: null, confirmed_at: null, installed_at: null },
    ];
    const res = await setStatus('s1', 'installed');
    expect(res.status).toBe(200);
    const up = orderUpdate();
    expect(up.status).toBe('installed');
    expect(up.sent_at).toEqual(expect.any(String));
    expect(up.confirmed_at).toEqual(expect.any(String));
    expect(up.installed_at).toEqual(expect.any(String));
  });

  it('jumping installed → draft clears the stamps and drops the appointment', async () => {
    db.responses['orders.select'] = [
      {
        id: 's2',
        status: 'installed',
        sent_at: '2026-08-01T00:00:00.000Z',
        confirmed_at: '2026-08-02T00:00:00.000Z',
        installed_at: '2026-08-03T00:00:00.000Z',
      },
    ];
    const res = await setStatus('s2', 'draft');
    expect(res.status).toBe(200);
    const up = orderUpdate();
    expect(up.status).toBe('draft');
    expect(up.sent_at).toBeNull();
    expect(up.confirmed_at).toBeNull();
    expect(up.installed_at).toBeNull();
    expect(db.calls).toContain('appointments.delete');
  });

  it('moves an expired estimate forward to awaiting_payment', async () => {
    db.responses['orders.select'] = [
      { id: 's3', status: 'expired', sent_at: '2026-07-01T00:00:00.000Z', confirmed_at: null, installed_at: null },
    ];
    const res = await setStatus('s3', 'awaiting_payment');
    expect(res.status).toBe(200);
    const up = orderUpdate();
    expect(up.status).toBe('awaiting_payment');
    // An existing stamp is never overwritten.
    expect(up.sent_at).toBe('2026-07-01T00:00:00.000Z');
    expect(up.confirmed_at).toEqual(expect.any(String));
    expect(up.installed_at).toBeNull();
    // Target is below `ready`, so any installation visit must go.
    expect(db.calls).toContain('appointments.delete');
  });

  it('keeps the installation appointment when the target is ready or later', async () => {
    db.responses['orders.select'] = [
      { id: 's4', status: 'installed', sent_at: null, confirmed_at: null, installed_at: '2026-08-03T00:00:00.000Z' },
    ];
    const res = await setStatus('s4', 'ready');
    expect(res.status).toBe(200);
    expect(orderUpdate().installed_at).toBeNull();
    expect(db.calls).not.toContain('appointments.delete');
  });

  it('logs the manual change with both stages', async () => {
    db.responses['orders.select'] = [
      { id: 's5', status: 'sent', sent_at: null, confirmed_at: null, installed_at: null },
    ];
    await setStatus('s5', 'ready');
    const logs = db.insertPayloads['order_logs'] as Array<{ message: string }>;
    expect(logs?.[0]?.message).toBe('Status manually changed from sent to ready.');
  });

  it('409 when the order is already in the target status, with no write', async () => {
    db.responses['orders.select'] = [
      { id: 's6', status: 'ready', sent_at: null, confirmed_at: null, installed_at: null },
    ];
    const res = await setStatus('s6', 'ready');
    expect(res.status).toBe(409);
    expect(db.calls).not.toContain('orders.update');
  });

  it('400 for a status outside the six lifecycle stages', async () => {
    db.responses['orders.select'] = [
      { id: 's7', status: 'draft', sent_at: null, confirmed_at: null, installed_at: null },
    ];
    const res = await setStatus('s7', 'expired');
    expect(res.status).toBe(400);
    expect(db.calls).not.toContain('orders.update');
  });

  it('404 for a missing order', async () => {
    db.responses['orders.select'] = [];
    const res = await setStatus('nope', 'ready');
    expect(res.status).toBe(404);
  });
});

describe('DELETE /api/orders/:id', () => {
  it('deletes an existing order', async () => {
    db.responses['orders.select'] = [{ id: 'e1' }];
    const res = await ordersApp.request('/e1', { method: 'DELETE' }, ENV);
    expect(res.status).toBe(200);
    expect(db.calls).toContain('orders.delete');
  });

  it('404 for a missing order', async () => {
    db.responses['orders.select'] = [];
    const res = await ordersApp.request('/nope', { method: 'DELETE' }, ENV);
    expect(res.status).toBe(404);
  });
});

describe('POST /api/orders/:id/cut-done', () => {
  /** Helper: POST the toggle body to the cut-done route. */
  const toggle = (path: string, done: boolean) =>
    ordersApp.request(
      path,
      { method: 'POST', body: JSON.stringify({ done }), headers: { 'Content-Type': 'application/json' } },
      ENV
    );

  it('stamps cut_done_at when toggled on (confirmed, not yet cut)', async () => {
    db.responses['orders.select'] = [{ id: 'e1', status: 'in_progress', cut_done_at: null, payments: [] }];
    const res = await toggle('/e1/cut-done', true);
    expect(res.status).toBe(200);
    expect(db.calls).toContain('orders.update'); // stamp written
  });

  it('clears cut_done_at when toggled off (reversible)', async () => {
    db.responses['orders.select'] = [
      { id: 'e1', status: 'ready', cut_done_at: '2026-07-13T10:00:00.000Z', payments: [] },
    ];
    const res = await toggle('/e1/cut-done', false);
    expect(res.status).toBe(200);
    expect(db.calls).toContain('orders.update'); // cleared back to null
  });

  it('no-ops when already in the requested state (keeps the original date)', async () => {
    db.responses['orders.select'] = [
      { id: 'e1', status: 'ready', cut_done_at: '2026-07-13T10:00:00.000Z', payments: [] },
    ];
    const res = await toggle('/e1/cut-done', true); // already done → no write
    expect(res.status).toBe(200);
    expect(db.calls).not.toContain('orders.update');
  });

  it('409 when the order is not yet confirmed', async () => {
    db.responses['orders.select'] = [{ id: 'e1', status: 'sent', cut_done_at: null }];
    const res = await toggle('/e1/cut-done', true);
    expect(res.status).toBe(409);
  });

  it('400 on a malformed body', async () => {
    db.responses['orders.select'] = [{ id: 'e1', status: 'in_progress', cut_done_at: null }];
    const res = await ordersApp.request('/e1/cut-done', { method: 'POST' }, ENV); // no body
    expect(res.status).toBe(400);
  });

  it('404 for a missing order', async () => {
    db.responses['orders.select'] = [];
    const res = await toggle('/nope/cut-done', true);
    expect(res.status).toBe(404);
  });
});

describe('POST /api/orders/:id/payments/:paymentId/receipt', () => {
  /**
   * Confirmed order with one recorded payment, ready to receipt. The
   * public_token is already set so the happy path needs no token mint
   * (that behavior is pinned by the send-invoice implementation).
   */
  const receiptOrder = () => ({
    id: 'e5',
    status: 'in_progress',
    order_number: 'F0307-126',
    order_date: '2026-07-03',
    expiry_date: '2026-07-17',
    subtotal: 100, discount_amount: 0, taxable_amount: 100, tax_amount: 13, total: 113,
    public_token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    terms_snapshot: 'T&C',
    line_items: [],
    payments: [{ id: 'p1', order_id: 'e5', amount: 50, paid_on: '2026-07-10', note: '' }],
    customer: { first_name: 'A', last_name: 'B', email: 'a@example.com',
      phone: '', shipping_address_line1: '', shipping_address_line2: '', shipping_city: '',
      shipping_province: '', shipping_postal_code: '', billing_same_as_shipping: true,
      billing_address_line1: '', billing_address_line2: '', billing_city: '',
      billing_province: '', billing_postal_code: '' },
  });

  const COMPANY = {
    company_name: 'Blinds Nisa', logo_url: null, email: 'x@y.z', phone: '', address: '',
    hst_number: '', terms_and_conditions: 'T&C', default_expiry_days: 14,
  };

  /** POSTs the receipt route with an optional JSON body. */
  const post = (path: string, body?: unknown) =>
    ordersApp.request(
      path,
      body === undefined
        ? { method: 'POST' }
        : { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } },
      ENV
    );

  /**
   * Intercepts Resend for the duration of `run`, capturing request
   * bodies; `status`/`reply` script the API's answer (a fetch-level
   * mock, so sendEmail is exercised for real).
   */
  async function withResend(
    status: number,
    reply: unknown,
    run: () => Promise<void>
  ): Promise<string[]> {
    const sent: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes('api.resend.com')) {
        sent.push(String(init?.body ?? ''));
        return new Response(JSON.stringify(reply), { status });
      }
      return realFetch(url as never, init as never);
    }) as typeof fetch;
    try {
      await run();
    } finally {
      globalThis.fetch = realFetch;
    }
    return sent;
  }

  it('sends the receipt, stamps receipt_sent_at, and logs the activity', async () => {
    db.responses['orders.select'] = [receiptOrder()];
    db.responses['company_settings.select'] = [COMPANY];

    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/e5/payments/p1/receipt', { message: 'Thanks!' });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { amount_paid: number } };
      expect(body.data.amount_paid).toBe(50);
      // Success effects: stamp written, activity row inserted.
      expect(db.calls).toContain('payments.update');
      const logs = db.insertPayloads['order_logs'] as Array<{ message: string }>;
      expect(logs?.[0]?.message).toBe('Receipt for $50.00 emailed to a@example.com.');
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('F0307-126');
    // The token already existed, so no order row write happened.
    expect(db.calls).not.toContain('orders.update');
  });

  it('404 when the payment does not belong to the order', async () => {
    db.responses['orders.select'] = [receiptOrder()];
    db.responses['company_settings.select'] = [COMPANY];
    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/e5/payments/not-mine/receipt');
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: string }).error).toBe('Payment not found on this order.');
      expect(db.calls).not.toContain('payments.update');
    });
    expect(sent).toHaveLength(0); // nothing emailed
  });

  it('400 when the customer has no email address', async () => {
    const order = receiptOrder();
    order.customer.email = '';
    db.responses['orders.select'] = [order];
    db.responses['company_settings.select'] = [COMPANY];
    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/e5/payments/p1/receipt');
      expect(res.status).toBe(400);
    });
    expect(sent).toHaveLength(0);
  });

  it('502 on email failure with no receipt_sent_at stamp or log written', async () => {
    db.responses['orders.select'] = [receiptOrder()];
    db.responses['company_settings.select'] = [COMPANY];
    await withResend(401, { message: 'API key is invalid' }, async () => {
      const res = await post('/e5/payments/p1/receipt');
      expect(res.status).toBe(502);
      expect(((await res.json()) as { error: string }).error).toBe('API key is invalid');
      // Failed send → payment row untouched, nothing logged.
      expect(db.calls).not.toContain('payments.update');
      expect(db.insertPayloads['order_logs']).toBeUndefined();
    });
  });
});

describe('POST /api/orders/:id/cancel-request/resolve', () => {
  /**
   * Order with an OPEN cancellation request, in the only window where
   * one can be granted: awaiting_payment with an empty ledger.
   */
  const requestedOrder = (over: Record<string, unknown> = {}) => ({
    id: 'e6',
    status: 'awaiting_payment',
    order_number: 'F0307-127',
    order_date: '2026-07-03',
    expiry_date: '2026-07-17',
    subtotal: 100, discount_amount: 0, taxable_amount: 100, tax_amount: 13, total: 113,
    public_token: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    terms_snapshot: 'T&C',
    confirmed_at: '2026-07-20T10:00:00.000Z',
    cancel_requested_at: '2026-07-21T09:00:00.000Z',
    cancel_request_note: 'Changed my mind',
    line_items: [],
    payments: [],
    customer: { id: 'c1', first_name: 'A', last_name: 'B', email: 'a@example.com',
      shipping_address_line1: '', shipping_address_line2: '', shipping_city: '',
      shipping_province: '', shipping_postal_code: '', billing_same_as_shipping: true,
      billing_address_line1: '', billing_address_line2: '', billing_city: '',
      billing_province: '', billing_postal_code: '' },
    ...over,
  });

  const COMPANY2 = {
    company_name: 'Blinds Nisa', logo_url: null, email: 'x@y.z', phone: '', address: '',
    hst_number: '', terms_and_conditions: 'T&C', default_expiry_days: 14,
  };

  const post = (path: string, body: unknown) =>
    ordersApp.request(
      path,
      { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } },
      ENV
    );

  /** Same Resend interception used by the receipt suite. */
  async function withResend(
    status: number,
    reply: unknown,
    run: () => Promise<void>
  ): Promise<string[]> {
    const sent: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes('api.resend.com')) {
        sent.push(String(init?.body ?? ''));
        return new Response(JSON.stringify(reply), { status });
      }
      return realFetch(url as never, init as never);
    }) as typeof fetch;
    try {
      await run();
    } finally {
      globalThis.fetch = realFetch;
    }
    return sent;
  }

  it('accepting reverses the confirmation and emails nobody', async () => {
    db.responses['orders.select'] = [requestedOrder()];
    db.responses['company_settings.select'] = [COMPANY2];
    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/e6/cancel-request/resolve', { accept: true });
      expect(res.status).toBe(200);
      expect(db.calls).toContain('orders.update');
      const logs = db.insertPayloads['order_logs'] as Array<{ message: string }>;
      expect(logs?.[0]?.message).toBe('Cancellation request accepted — confirmation reversed.');
    });
    // Accepting is self-explanatory on the customer's page — no email.
    expect(sent).toHaveLength(0);
  });

  it('refuses to accept once a payment exists', async () => {
    db.responses['orders.select'] = [requestedOrder({ payments: [{ id: 'p1', amount: 25 }] })];
    db.responses['company_settings.select'] = [COMPANY2];
    const res = await post('/e6/cancel-request/resolve', { accept: true });
    expect(res.status).toBe(409);
    expect(db.calls).not.toContain('orders.update');
  });

  it('refuses to accept an order that has left awaiting_payment', async () => {
    db.responses['orders.select'] = [requestedOrder({ status: 'ready' })];
    db.responses['company_settings.select'] = [COMPANY2];
    const res = await post('/e6/cancel-request/resolve', { accept: true });
    expect(res.status).toBe(409);
    expect(db.calls).not.toContain('orders.update');
  });

  it('denying emails the customer, then clears the request', async () => {
    db.responses['orders.select'] = [requestedOrder()];
    db.responses['company_settings.select'] = [COMPANY2];
    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/e6/cancel-request/resolve', {
        accept: false,
        message: 'Already in production.',
      });
      expect(res.status).toBe(200);
      expect(db.calls).toContain('orders.update');
      const logs = db.insertPayloads['order_logs'] as Array<{ message: string }>;
      expect(logs?.[0]?.message).toBe(
        'Cancellation request denied — customer notified at a@example.com.'
      );
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('F0307-127');
    expect(sent[0]).toContain('Already in production.');
  });

  it('502 on a failed denial email leaves the request open for a retry', async () => {
    db.responses['orders.select'] = [requestedOrder()];
    db.responses['company_settings.select'] = [COMPANY2];
    await withResend(401, { message: 'API key is invalid' }, async () => {
      const res = await post('/e6/cancel-request/resolve', { accept: false });
      expect(res.status).toBe(502);
      // Email-then-persist: nothing cleared, nothing logged.
      expect(db.calls).not.toContain('orders.update');
      expect(db.insertPayloads['order_logs']).toBeUndefined();
    });
  });

  it('denies without a send when the customer has no email on file', async () => {
    const order = requestedOrder();
    order.customer.email = '';
    db.responses['orders.select'] = [order];
    db.responses['company_settings.select'] = [COMPANY2];
    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/e6/cancel-request/resolve', { accept: false });
      // A missing address must never trap staff in an unresolvable request.
      expect(res.status).toBe(200);
      expect(db.calls).toContain('orders.update');
      const logs = db.insertPayloads['order_logs'] as Array<{ message: string }>;
      expect(logs?.[0]?.message).toBe(
        'Cancellation request denied — customer has no email address on file.'
      );
    });
    expect(sent).toHaveLength(0);
  });

  it('409 when there is no open request', async () => {
    db.responses['orders.select'] = [requestedOrder({ cancel_requested_at: null })];
    db.responses['company_settings.select'] = [COMPANY2];
    const res = await post('/e6/cancel-request/resolve', { accept: true });
    expect(res.status).toBe(409);
    expect(db.calls).not.toContain('orders.update');
  });

  it('404 for a missing order', async () => {
    db.responses['orders.select'] = [];
    db.responses['company_settings.select'] = [COMPANY2];
    const res = await post('/nope/cancel-request/resolve', { accept: true });
    expect(res.status).toBe(404);
  });

  it('400 on an unknown body field (strict schema)', async () => {
    db.responses['orders.select'] = [requestedOrder()];
    db.responses['company_settings.select'] = [COMPANY2];
    const res = await post('/e6/cancel-request/resolve', { accept: true, status: 'installed' });
    expect(res.status).toBe(400);
  });
});

describe('POST /api/orders/:id/public-token', () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const post = (path: string) => ordersApp.request(path, { method: 'POST' }, ENV);

  it('mints a token when the order has none, and logs it once', async () => {
    db.responses['orders.select'] = [{ id: 'o1', public_token: null }];
    const res = await post('/o1/public-token');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { public_token: string } };
    expect(body.data.public_token).toMatch(UUID_RE);
    expect(db.insertPayloads['order_logs']).toHaveLength(1);
  });

  it('returns the existing token unchanged and logs nothing', async () => {
    const existing = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    db.responses['orders.select'] = [{ id: 'o1', public_token: existing }];
    const res = await post('/o1/public-token');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { public_token: string } };
    expect(body.data.public_token).toBe(existing);
    expect(db.insertPayloads['order_logs']).toBeUndefined();
    expect(db.calls).not.toContain('orders.update');
  });

  it('404s an unknown order', async () => {
    db.responses['orders.select'] = [];
    const res = await post('/nope/public-token');
    expect(res.status).toBe(404);
  });
});

/**
 * Intercepts Resend for the duration of `run`, capturing every request
 * body sent. `status`/`reply` script the API's answer, so `sendEmail` is
 * exercised for real rather than stubbed.
 */
async function withResend(
  status: number,
  reply: unknown,
  run: () => Promise<void>
): Promise<string[]> {
  const sent: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).includes('api.resend.com')) {
      sent.push(String(init?.body ?? ''));
      return new Response(JSON.stringify(reply), { status });
    }
    return realFetch(url as never, init as never);
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = realFetch;
  }
  return sent;
}

/** Company settings row shared by the warranty suites. */
const WARRANTY_COMPANY = {
  company_name: 'Blinds Nisa', logo_url: null, email: 'x@y.z', phone: '', address: '',
  hst_number: '', terms_and_conditions: 'T&C', default_expiry_days: 14,
};

/** Customer with everything the certificate prints. */
const WARRANTY_CUSTOMER = {
  first_name: 'A', last_name: 'B', email: 'a@example.com',
  phone: '', shipping_address_line1: '', shipping_address_line2: '', shipping_city: '',
  shipping_province: '', shipping_postal_code: '', billing_same_as_shipping: true,
  billing_address_line1: '', billing_address_line2: '', billing_city: '',
  billing_province: '', billing_postal_code: '',
};

/** Messages written to the activity trail during a test. */
const logMessages = () =>
  ((db.insertPayloads['order_logs'] ?? []) as Array<{ message: string }>).map((l) => l.message);

describe('POST /api/orders/:id/payments — 50% production trigger', () => {
  /**
   * A confirmed but unpaid order (total 113 → 50% deposit 56.50). The
   * `payments` array is the ledger state the fake DB reports back AFTER
   * the payment insert, which is what `recordOrderPayment` re-reads to
   * decide whether the deposit has been reached — so each test sets it to
   * the post-payment total it is exercising. `orders.update` firing is the
   * observable signal that the order advanced to in_progress; a suite with
   * no other update path, so its presence/absence is unambiguous.
   */
  const awaitingOrder = (over: Record<string, unknown> = {}) => ({
    id: 'ap1',
    status: 'awaiting_payment',
    order_number: 'F0307-200',
    order_date: '2026-07-03',
    total: 113,
    warranty_sent_at: null,
    warranty_starts_on: null,
    line_items: [
      { item_type: 'blind', room_name: 'Den', blinds_type: 'Roller', control_name: 'Chain', quantity: 1 },
    ],
    payments: [],
    customer: { ...WARRANTY_CUSTOMER },
    ...over,
  });

  const post = (path: string, body: unknown) =>
    ordersApp.request(
      path,
      { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } },
      ENV
    );

  beforeEach(() => {
    db.responses['company_settings.select'] = [WARRANTY_COMPANY];
    db.responses['payments.insert'] = [{ id: 'p9' }];
  });

  it('advances to in_progress once the ledger reaches the 50% deposit', async () => {
    // 60 paid ≥ 56.50 deposit → production begins.
    db.responses['orders.select'] = [
      awaitingOrder({ payments: [{ id: 'p9', order_id: 'ap1', amount: 60, paid_on: '2026-07-10', note: '' }] }),
    ];
    const res = await post('/ap1/payments', { amount: 60 });
    expect(res.status).toBe(201);
    expect(db.calls).toContain('orders.update');
  });

  it('advances when a later payment tops the ledger up over the deposit', async () => {
    // 30 already on file + 30 now = 60 ≥ 56.50 → production begins even
    // though neither payment alone reached the deposit.
    db.responses['orders.select'] = [
      awaitingOrder({
        payments: [
          { id: 'p1', order_id: 'ap1', amount: 30, paid_on: '2026-07-09', note: '' },
          { id: 'p9', order_id: 'ap1', amount: 30, paid_on: '2026-07-10', note: '' },
        ],
      }),
    ];
    const res = await post('/ap1/payments', { amount: 30 });
    expect(res.status).toBe(201);
    expect(db.calls).toContain('orders.update');
  });

  it('records a sub-deposit payment without advancing to in_progress', async () => {
    // 40 paid < 56.50 deposit → recorded, but stays awaiting_payment.
    db.responses['orders.select'] = [
      awaitingOrder({ payments: [{ id: 'p9', order_id: 'ap1', amount: 40, paid_on: '2026-07-10', note: '' }] }),
    ];
    const res = await post('/ap1/payments', { amount: 40 });
    expect(res.status).toBe(201);
    expect(db.calls).toContain('payments.insert');
    expect(db.calls).not.toContain('orders.update');
  });
});

describe('warranty issue on paid-in-full', () => {
  /**
   * A confirmed order whose ledger ALREADY settles the total — the state
   * the fake DB reports back after the payment insert, which is what the
   * warranty issuer reads. Overrides let each test vary the stamp, the
   * customer's email, or the amount still owed.
   */
  const paidOrder = (over: Record<string, unknown> = {}) => ({
    id: 'w1',
    status: 'in_progress',
    order_number: 'F0307-126',
    order_date: '2026-07-03',
    expiry_date: '2026-07-17',
    subtotal: 100, discount_amount: 0, taxable_amount: 100, tax_amount: 13, total: 113,
    public_token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    warranty_sent_at: null,
    warranty_starts_on: null,
    line_items: [
      {
        item_type: 'blind', room_name: 'Living Room', blinds_type: 'Roller',
        control_name: 'Motorized (Bluetooth)', quantity: 2,
      },
    ],
    payments: [{ id: 'p1', order_id: 'w1', amount: 113, paid_on: '2026-07-10', note: '' }],
    customer: { ...WARRANTY_CUSTOMER },
    ...over,
  });

  const post = (path: string, body: unknown) =>
    ordersApp.request(
      path,
      { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } },
      ENV
    );

  beforeEach(() => {
    db.responses['company_settings.select'] = [WARRANTY_COMPANY];
    db.responses['payments.insert'] = [{ id: 'p9' }];
  });

  it('emails the certificate when a payment clears the balance', async () => {
    db.responses['orders.select'] = [paidOrder()];
    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/w1/payments', { amount: 113 });
      expect(res.status).toBe(201);
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('F0307-126-warranty.pdf');
    expect(logMessages()).toContain('Warranty certificate emailed to a@example.com.');
  });

  it('does not email while money is still owed', async () => {
    db.responses['orders.select'] = [
      paidOrder({
        payments: [{ id: 'p1', order_id: 'w1', amount: 50, paid_on: '2026-07-10', note: '' }],
      }),
    ];
    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/w1/payments', { amount: 50 });
      expect(res.status).toBe(201);
    });
    expect(sent).toHaveLength(0);
  });

  it('does not email twice — the stamp is the idempotency guard', async () => {
    db.responses['orders.select'] = [paidOrder({ warranty_sent_at: '2026-07-10T12:00:00.000Z' })];
    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/w1/payments', { amount: 113 });
      expect(res.status).toBe(201);
    });
    expect(sent).toHaveLength(0);
  });

  it('still records the payment (201) when the warranty email fails', async () => {
    db.responses['orders.select'] = [paidOrder()];
    await withResend(401, { message: 'API key is invalid' }, async () => {
      const res = await post('/w1/payments', { amount: 113 });
      expect(res.status).toBe(201);
    });
    expect(logMessages()).toContain('Warranty email failed: API key is invalid');
  });

  it('skips the send, with a reason logged, when the customer has no email', async () => {
    db.responses['orders.select'] = [
      paidOrder({ customer: { ...WARRANTY_CUSTOMER, email: '' } }),
    ];
    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/w1/payments', { amount: 113 });
      expect(res.status).toBe(201);
    });
    expect(sent).toHaveLength(0);
    expect(logMessages()).toContain('Warranty not emailed — no email address on file.');
  });
});

describe('POST /api/orders/:id/warranty', () => {
  const order = (over: Record<string, unknown> = {}) => ({
    id: 'w2',
    status: 'in_progress',
    order_number: 'F0307-127',
    order_date: '2026-07-03',
    total: 113,
    public_token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    warranty_sent_at: null,
    warranty_starts_on: '2026-07-10',
    line_items: [
      { item_type: 'blind', room_name: 'Den', blinds_type: 'Zebra', control_name: 'Chain', quantity: 1 },
    ],
    payments: [{ id: 'p1', order_id: 'w2', amount: 113, paid_on: '2026-07-10', note: '' }],
    customer: { ...WARRANTY_CUSTOMER },
    ...over,
  });

  const post = (path: string) => ordersApp.request(path, { method: 'POST' }, ENV);

  beforeEach(() => {
    db.responses['company_settings.select'] = [WARRANTY_COMPANY];
  });

  it('409s while the order still owes money, without emailing', async () => {
    db.responses['orders.select'] = [
      order({ payments: [{ id: 'p1', order_id: 'w2', amount: 50, paid_on: '2026-07-10', note: '' }] }),
    ];
    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/w2/warranty');
      expect(res.status).toBe(409);
    });
    expect(sent).toHaveLength(0);
  });

  it('resends for an order that already has a stamp', async () => {
    db.responses['orders.select'] = [order({ warranty_sent_at: '2026-07-10T12:00:00.000Z' })];
    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/w2/warranty');
      expect(res.status).toBe(200);
    });
    expect(sent).toHaveLength(1);
  });

  it('400s when the customer has no email address', async () => {
    db.responses['orders.select'] = [order({ customer: { ...WARRANTY_CUSTOMER, email: '' } })];
    const sent = await withResend(200, { id: 'email_1' }, async () => {
      const res = await post('/w2/warranty');
      expect(res.status).toBe(400);
    });
    expect(sent).toHaveLength(0);
  });

  it('502s when the email provider rejects the send', async () => {
    db.responses['orders.select'] = [order()];
    await withResend(401, { message: 'API key is invalid' }, async () => {
      const res = await post('/w2/warranty');
      expect(res.status).toBe(502);
      expect(((await res.json()) as { error: string }).error).toBe('API key is invalid');
    });
  });
});

describe('Curtains line items', () => {
  /**
   * A create payload whose single item is a curtain. `payload()` returns
   * an inferred type whose line-item shape has non-null hardware ids, so
   * the assignment needs the cast — the request body is JSON either way,
   * and the schema under test is what validates it.
   */
  function curtainPayload(overrides: Record<string, unknown> = {}) {
    const p = payload() as unknown as { line_items: Record<string, unknown>[] };
    p.line_items = [
      {
        item_type: 'blind',
        room_name: 'Lounge',
        blinds_type: 'Curtains',
        panels: [300],
        height_cm: 250,
        material_id: MATERIAL.id,
        cassette_id: null,
        bottom_rail_id: null,
        control_id: CONTROL.id,
        color: '',
        note: '',
        installation_id: INSTALL.id,
        attributes: { pleat_type_id: PLEAT.id },
        quantity: 1,
        ...overrides,
      },
    ];
    return p;
  }

  /** POSTs a payload to the create route with a successful order insert. */
  function create(body: unknown) {
    db.orderInsertResults = [{ data: { id: 'c1', subtotal: 0 } }];
    return ordersApp.request(
      '/',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      ENV
    );
  }

  beforeEach(() => {
    db.responses['pleat_types.select'] = [PLEAT];
  });

  it('snapshots the pleat into attributes and the installation onto its columns', async () => {
    const res = await create(curtainPayload());
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    // The pleat multiplier is still an attribute; the installation charge
    // is a real slot since migration 35 and lands in its own columns.
    expect(rows[0].attributes).toEqual({
      pleat_type_id: PLEAT.id,
      pleat_name: 'Pinch',
      pleat_multiplier: 2.5,
    });
    expect(rows[0].installation_id).toBe(INSTALL.id);
    expect(rows[0].installation_name).toBe('Rod');
    expect(rows[0].installation_price_per_item).toBe(45);
    // MATERIAL is $55 per running metre here: 3.0 × 2.5 × 55 = 412.50,
    // + 1 panel × 0.5 m × 55 = 27.50 hem allowance, control $0,
    // installation $45.
    expect(rows[0].unit_price).toBe(485);
    expect(rows[0].cassette_id).toBeNull();
    expect(rows[0].cassette_name).toBeNull();
    expect(rows[0].cassette_price_per_m).toBeNull();
    expect(rows[0].bottom_rail_id).toBeNull();
  });

  it('rejects a client-supplied pleat multiplier', async () => {
    const res = await create(
      curtainPayload({ attributes: { pleat_type_id: PLEAT.id, pleat_multiplier: 99 } })
    );
    expect(res.status).toBe(400);
    expect(db.insertPayloads['line_items']).toBeUndefined();
  });

  it('rejects a client-supplied installation price', async () => {
    const res = await create(curtainPayload({ attributes: { installation_price: 0 } }));
    expect(res.status).toBe(400);
  });

  it('rejects a cassette id on a type that has no cassette', async () => {
    const res = await create(curtainPayload({ cassette_id: CASSETTE.id }));
    expect(res.status).toBe(400);
  });

  it('rejects a bottom rail id on a type that has no bottom rail', async () => {
    const res = await create(curtainPayload({ bottom_rail_id: BOTTOM_RAIL.id }));
    expect(res.status).toBe(400);
  });

  it('prices a curtain with no pleat chosen as flat fabric', async () => {
    const res = await create(curtainPayload({ attributes: {} }));
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    // 3.0 × 1 × 55 = 165, + 27.50 hem allowance, + the $45 installation
    // that Curtains still carries — the pleat is what is missing here.
    expect(rows[0].unit_price).toBe(237.5);
    expect(rows[0].attributes).toEqual({});
  });

  it('prices a curtain with no installation scoped as fabric alone', async () => {
    // Unscope every installation option: the slot disappears for Curtains
    // and the rod/track charge leaves the price with it.
    db.responses['installation_option_blind_types.select'] = [];
    const res = await create(curtainPayload({ attributes: {}, installation_id: null }));
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(rows[0].unit_price).toBe(192.5);
    expect(rows[0].installation_id).toBeNull();
    expect(rows[0].installation_price_per_item).toBeNull();
  });

  it('rejects an installation id on a type with none scoped', async () => {
    const p = payload() as unknown as { line_items: Record<string, unknown>[] };
    p.line_items[0].installation_id = INSTALL.id;
    const res = await create(p);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: 'Item 1: Roller does not take an installation option.',
    });
  });

  it('saves a blind with no control when none is scoped to its type', async () => {
    // Unscope every control: the slot disappears, the id must be absent,
    // and the control simply prices at 0.
    db.responses['control_option_blind_types.select'] = [];
    const p = payload() as unknown as { line_items: Record<string, unknown>[] };
    p.line_items[0].control_id = null;
    const res = await create(p);
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(rows[0].control_id).toBeNull();
    expect(rows[0].control_name).toBeNull();
    expect(rows[0].control_price_per_item).toBeNull();
  });

  it('saves a draft blind with a scoped control left open — at $0, snapshot null', async () => {
    const p = payload() as unknown as { line_items: Record<string, unknown>[] };
    p.line_items[0].control_id = null;
    const res = await create(p);
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(rows[0].control_id).toBeNull();
    expect(rows[0].control_name).toBeNull();
    expect(rows[0].line_total).toBe(0);
    // Only the 25.00 preset reaches the subtotal.
    expect((db.insertPayloads['orders']?.[0] as Record<string, number>).subtotal).toBe(25);
  });

  it('accepts anything for an unknown legacy blind type', async () => {
    // Free text from before the blind-type dropdown existed resolves to no
    // scoping row, so no slot is demanded and none is refused.
    const p = payload() as unknown as { line_items: Record<string, unknown>[] };
    p.line_items[0].blinds_type = 'Venetian (legacy)';
    p.line_items[0].cassette_id = null;
    p.line_items[0].bottom_rail_id = null;
    const res = await create(p);
    expect(res.status).toBe(201);
  });

  it('fails when the chosen pleat type has been deleted', async () => {
    db.responses['pleat_types.select'] = [];
    const res = await create(curtainPayload());
    expect(res.status).toBe(400);
  });

  it('saves a draft blind missing its cassette at $0', async () => {
    const p = payload() as unknown as { line_items: Record<string, unknown>[] };
    p.line_items[0].cassette_id = null;
    const res = await create(p);
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(rows[0].cassette_name).toBeNull();
    expect(rows[0].line_total).toBe(0);
  });
});

describe('Dual Shades line items', () => {
  const TYPE_DUAL = { id: '88888888-8888-4888-8888-888888888883', name: 'Dual Shades' };
  const BACK = { id: '99999999-9999-4999-8999-999999999991', name: 'Linen Grey', price_per_sqm: 45 };
  const json = { 'Content-Type': 'application/json' };

  /** One Dual item; Roller-like hardware (cassette, rail, control). */
  function dualPayload(overrides: Record<string, unknown> = {}) {
    const p = payload() as unknown as { line_items: Record<string, unknown>[] };
    p.line_items = [
      {
        item_type: 'blind',
        room_name: 'Bedroom',
        blinds_type: 'Dual Shades',
        panels: [100],
        height_cm: 200,
        material_id: MATERIAL.id,
        cassette_id: CASSETTE.id,
        bottom_rail_id: BOTTOM_RAIL.id,
        control_id: CONTROL.id,
        color: 'White',
        note: '',
        attributes: { back_material_id: BACK.id, back_color: 'Grey' },
        quantity: 1,
        ...overrides,
      },
    ];
    return p;
  }

  /** POSTs a payload to the create route (creates a draft) with a successful order insert. */
  function create(body: unknown) {
    db.orderInsertResults = [{ data: { id: 'd1', subtotal: 0 } }];
    return ordersApp.request('/', { method: 'POST', headers: json, body: JSON.stringify(body) }, ENV);
  }

  beforeEach(() => {
    // The fake returns the whole list for any `.in()` filter; both the
    // front lookup and the back catalog-ref lookup read it by id.
    db.responses['materials.select'] = [MATERIAL, BACK];
    db.responses['blind_types.select'] = [TYPE_ROLLER, TYPE_CURTAINS, TYPE_DUAL];
    db.responses['cassette_option_blind_types.select'] = [
      { cassette_option_id: CASSETTE.id, blind_type_id: TYPE_ROLLER.id },
      { cassette_option_id: CASSETTE.id, blind_type_id: TYPE_DUAL.id },
    ];
    db.responses['bottom_rail_option_blind_types.select'] = [
      { bottom_rail_option_id: BOTTOM_RAIL.id, blind_type_id: TYPE_ROLLER.id },
      { bottom_rail_option_id: BOTTOM_RAIL.id, blind_type_id: TYPE_DUAL.id },
    ];
    db.responses['control_option_blind_types.select'] = [
      { control_option_id: CONTROL.id, blind_type_id: TYPE_ROLLER.id },
      { control_option_id: CONTROL.id, blind_type_id: TYPE_CURTAINS.id },
      { control_option_id: CONTROL.id, blind_type_id: TYPE_DUAL.id },
    ];
  });

  it('snapshots the back fabric and prices both fabrics', async () => {
    const res = await create(dualPayload());
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(rows[0].attributes).toEqual({
      back_material_id: BACK.id,
      back_color: 'Grey',
      back_material_name: 'Linen Grey',
      back_material_price_per_sqm: 45,
    });
    expect(rows[0].material_name).toBe('Blackout White');
    // 2 m² x (55 + 45) = 200; cassette per_m 20 x 1 m = 20; rail and
    // control are $0 (doubling covered by pricing.test.ts) → 220.
    expect(rows[0].unit_price).toBe(220);
  });

  it('saves a Dual draft without a back fabric as incomplete, charging nothing', async () => {
    const res = await create(dualPayload({ attributes: {} }));
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(rows[0].unit_price).toBe(0);
    expect(rows[0].line_total).toBe(0);
    expect(rows[0].attributes).toEqual({});
  });

  it('refuses a Dual line without a back fabric on a sent order', async () => {
    const future = torontoDateISO(14);
    const today = torontoDateISO();
    db.responses['orders.select'] = [{ id: 's1', status: 'sent', expiry_date: future, line_items: [] }];
    const p = dualPayload({ attributes: {} }) as unknown as { order_date: string; expiry_date: string };
    p.order_date = today;
    p.expiry_date = future;
    const res = await ordersApp.request('/s1', { method: 'PUT', body: JSON.stringify(p), headers: json }, ENV);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'Item 1 (Bedroom): choose a back fabric.' });
    expect(db.calls).not.toContain('line_items.delete');
    expect(db.calls).not.toContain('line_items.insert');
    expect(db.calls).not.toContain('orders.update');
  });

  it('rejects a client-supplied back fabric price', async () => {
    const res = await create(
      dualPayload({ attributes: { back_material_id: BACK.id, back_material_price_per_sqm: 0 } })
    );
    expect(res.status).toBe(400);
    expect(db.calls).not.toContain('orders.insert');
  });
});

/**
 * Line-item adjustment schemas: the three named money fields a client may
 * send, and the cross-field rules that no single field can express.
 */
describe('line item adjustment schemas', () => {
  /** A minimal valid custom item — the baseline each case mutates. */
  function customItem(extra: Record<string, unknown> = {}) {
    return {
      item_type: 'custom',
      title: 'Extra work',
      description: '',
      quantity: 1,
      unit_price: 40,
      ...extra,
    };
  }

  /** POSTs an order whose line items are exactly `items`. */
  function postItems(items: unknown[]) {
    db.orderInsertResults = [{ data: { id: 'c1', subtotal: 0 } }];
    const body = payload() as unknown as { line_items: unknown[] };
    body.line_items = items;
    return ordersApp.request(
      '/',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      ENV
    );
  }

  it('rejects an override on a custom item', async () => {
    const res = await postItems([customItem({ unit_price_override: 10 })]);
    expect(res.status).toBe(400);
  });

  it('rejects more than ten add-ons', async () => {
    const addons = Array.from({ length: 11 }, (_, i) => ({ label: `a${i}`, price: 1 }));
    const res = await postItems([customItem({ addons })]);
    expect(res.status).toBe(400);
  });

  it('rejects a negative add-on price', async () => {
    const res = await postItems([customItem({ addons: [{ label: 'a', price: -1 }] })]);
    expect(res.status).toBe(400);
  });

  it('rejects an add-on with an undeclared key', async () => {
    const res = await postItems([
      customItem({ addons: [{ label: 'a', price: 1, taxable: true }] }),
    ]);
    expect(res.status).toBe(400);
  });

  it('rejects an add-on with a blank label', async () => {
    const res = await postItems([customItem({ addons: [{ label: '', price: 1 }] })]);
    expect(res.status).toBe(400);
  });

  it('rejects a flat item with neither title nor description', async () => {
    const res = await postItems([customItem({ title: '', description: '' })]);
    expect(res.status).toBe(400);
  });

  it('rejects a flat item whose title and description are only whitespace', async () => {
    const res = await postItems([customItem({ title: '   ', description: '\n' })]);
    expect(res.status).toBe(400);
  });

  it('rejects a preset item with neither preset_id nor unit_price', async () => {
    const res = await postItems([
      { item_type: 'preset', title: 'Install', description: '', quantity: 1 },
    ]);
    expect(res.status).toBe(400);
  });

  it('accepts a flat item titled but not described', async () => {
    const res = await postItems([customItem({ title: 'Extra work', description: '' })]);
    expect(res.status).toBe(201);
  });

  it('accepts a flat item described but not titled', async () => {
    const res = await postItems([customItem({ title: '', description: 'Extra work' })]);
    expect(res.status).toBe(201);
  });

  it('still rejects an undeclared key on a flat item', async () => {
    const res = await postItems([customItem({ cost: 5 })]);
    expect(res.status).toBe(400);
  });
});

/**
 * Preset items are priced by the Worker from `preset_line_items`, exactly
 * like a material — the change that gives an overridden preset something
 * to reset TO. Rows saved before `preset_id` existed keep the older
 * client-priced behaviour.
 */
describe('preset pricing', () => {
  const PRESET = { id: '88888888-8888-4888-8888-888888888888', name: 'Installation', unit_price: 75 };

  /** POSTs an order whose line items are exactly `items`. */
  function postItems(items: unknown[]) {
    db.orderInsertResults = [{ data: { id: 'c1', subtotal: 0 } }];
    const body = payload() as unknown as { line_items: unknown[] };
    body.line_items = items;
    return ordersApp.request(
      '/',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      ENV
    );
  }

  /** The rows handed to the line_items bulk insert. */
  function insertedRows() {
    return (db.insertPayloads['line_items']?.[0] ?? []) as Record<string, unknown>[];
  }

  beforeEach(() => {
    db.responses['preset_line_items.select'] = [PRESET];
  });

  it('prices a preset item from the catalog and ignores any sent price', async () => {
    const res = await postItems([
      {
        item_type: 'preset',
        preset_id: PRESET.id,
        title: 'Installation',
        description: '',
        quantity: 2,
        unit_price: 5,
      },
    ]);
    expect(res.status).toBe(201);
    expect(insertedRows()[0].unit_price).toBe(75);
    expect(insertedRows()[0].line_total).toBe(150);
    expect(insertedRows()[0].preset_id).toBe(PRESET.id);
  });

  it('rejects a preset whose catalog row is gone', async () => {
    db.responses['preset_line_items.select'] = [];
    const res = await postItems([
      {
        item_type: 'preset',
        preset_id: PRESET.id,
        title: 'Installation',
        description: '',
        quantity: 1,
      },
    ]);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'Selected preset item no longer exists.' });
  });

  it('keeps honouring the sent price for a legacy preset with no preset_id', async () => {
    const res = await postItems([
      { item_type: 'preset', title: 'Installation', description: '', quantity: 2, unit_price: 60 },
    ]);
    expect(res.status).toBe(201);
    expect(insertedRows()[0].unit_price).toBe(60);
    expect(insertedRows()[0].preset_id).toBeNull();
  });
});

/**
 * Overrides and add-ons as they land on the row: `unit_price` is always
 * the price CHARGED, `base_unit_price` is non-null only while overridden,
 * and add-on prices are added once per line rather than per unit.
 */
describe('price overrides and add-ons', () => {
  const PRESET = { id: '88888888-8888-4888-8888-888888888888', name: 'Installation', unit_price: 75 };

  function postItems(items: unknown[]) {
    db.orderInsertResults = [{ data: { id: 'c1', subtotal: 0 } }];
    const body = payload() as unknown as { line_items: unknown[] };
    body.line_items = items;
    return ordersApp.request(
      '/',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      ENV
    );
  }

  function insertedRows() {
    return (db.insertPayloads['line_items']?.[0] ?? []) as Record<string, unknown>[];
  }

  beforeEach(() => {
    db.responses['preset_line_items.select'] = [PRESET];
  });

  it('charges the override and records the calculated price as the original', async () => {
    const res = await postItems([
      {
        item_type: 'preset',
        preset_id: PRESET.id,
        title: 'Installation',
        description: '',
        quantity: 2,
        unit_price_override: 50,
      },
    ]);
    expect(res.status).toBe(201);
    expect(insertedRows()[0].unit_price).toBe(50);
    expect(insertedRows()[0].base_unit_price).toBe(75);
    expect(insertedRows()[0].line_total).toBe(100);
  });

  it('ignores an override on a legacy preset with no catalog provenance', async () => {
    const res = await postItems([
      {
        item_type: 'preset',
        title: 'Installation',
        description: '',
        quantity: 1,
        unit_price: 60,
        unit_price_override: 10,
      },
    ]);
    expect(res.status).toBe(201);
    expect(insertedRows()[0].unit_price).toBe(60);
    expect(insertedRows()[0].base_unit_price).toBeNull();
  });

  it('overrides a blind price and keeps the formula figure as the original', async () => {
    const blind = { ...payload().line_items[0], unit_price_override: 100 };
    const res = await postItems([blind]);
    expect(res.status).toBe(201);
    // material 154 + cassette 28 + control 0 = 182 calculated, 100 charged.
    expect(insertedRows()[0].unit_price).toBe(100);
    expect(insertedRows()[0].base_unit_price).toBe(182);
    expect(insertedRows()[0].line_total).toBe(200); // 100 x qty 2
  });

  it('adds add-on prices once to the line total and snapshots them', async () => {
    const res = await postItems([
      {
        item_type: 'custom',
        title: 'Extra work',
        description: '',
        quantity: 3,
        unit_price: 100,
        addons: [{ label: 'Rush fee', price: 50 }],
      },
    ]);
    expect(res.status).toBe(201);
    expect(insertedRows()[0].line_total).toBe(350); // 100 x 3 + 50, not 100 x 3 + 150
    expect(insertedRows()[0].addons).toEqual([{ label: 'Rush fee', price: 50 }]);
  });

  it('carries show_original_price onto the row', async () => {
    const res = await postItems([
      {
        item_type: 'custom',
        title: 'Extra work',
        description: '',
        quantity: 1,
        unit_price: 10,
        show_original_price: false,
      },
    ]);
    expect(res.status).toBe(201);
    expect(insertedRows()[0].show_original_price).toBe(false);
  });

  it('gives blind and flat rows an identical column set', async () => {
    // The PostgREST bulk-insert rule: a key missing from one row is
    // NULL-filled across the batch and violates a not-null default.
    const res = await postItems([
      payload().line_items[0],
      { item_type: 'custom', title: 'Extra work', description: '', quantity: 1, unit_price: 40 },
    ]);
    expect(res.status).toBe(201);
    const rows = insertedRows();
    expect(rows.length).toBe(2);
    expect(Object.keys(rows[0]).sort()).toEqual(Object.keys(rows[1]).sort());
  });
});

describe('PUT /api/orders/:id — visibility gate', () => {
  const UID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const UID_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

  /** Seeds the pre-update read with one visible and one hidden item. */
  function seedExisting(status: string) {
    db.responses['orders.select'] = [
      {
        id: 'o1',
        status,
        expiry_date: '2026-07-17',
        line_items: [
          { position: 0, uid: UID_A, hidden: false, unit_price: 182, base_unit_price: null, addons: [] },
          { position: 1, uid: UID_B, hidden: true, unit_price: 25, base_unit_price: null, addons: [] },
        ],
      },
    ];
  }

  /** The saved payload, each item carrying the uid it came back with. */
  function editPayload() {
    const body = payload();
    (body.line_items[0] as Record<string, unknown>).uid = UID_A;
    (body.line_items[0] as Record<string, unknown>).hidden = false;
    (body.line_items[1] as Record<string, unknown>).uid = UID_B;
    (body.line_items[1] as Record<string, unknown>).hidden = true;
    return body;
  }

  async function put(body: unknown) {
    return ordersApp.request('/o1', {
      method: 'PUT',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
  }

  it('rejects showing a hidden item on a confirmed order', async () => {
    seedExisting('awaiting_payment');
    const body = editPayload();
    (body.line_items[1] as Record<string, unknown>).hidden = false;
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: 'Visibility can only be changed before the order is confirmed.',
    });
  });

  it('rejects adding a hidden item to a confirmed order', async () => {
    seedExisting('awaiting_payment');
    const body = editPayload();
    body.line_items.push({
      item_type: 'custom',
      title: 'Extra',
      description: '',
      quantity: 1,
      unit_price: 10,
      hidden: true,
    } as never);
    const res = await put(body);
    expect(res.status).toBe(400);
  });

  it('allows an unchanged visibility set on a confirmed order', async () => {
    seedExisting('awaiting_payment');
    const res = await put(editPayload());
    expect(res.status).toBe(200);
  });

  it('allows deleting a hidden item from a confirmed order', async () => {
    seedExisting('awaiting_payment');
    const body = editPayload();
    body.line_items = [body.line_items[0]];
    const res = await put(body);
    expect(res.status).toBe(200);
  });

  it('allows flipping visibility while the order is still sent', async () => {
    seedExisting('sent');
    const body = editPayload();
    (body.line_items[1] as Record<string, unknown>).hidden = false;
    const res = await put(body);
    expect(res.status).toBe(200);
  });
});

describe('PUT /api/orders/:id — expiry revive', () => {
  /** An ISO date `days` from today (negative = in the past). */
  function isoFromToday(days: number) {
    return torontoDateISO(days);
  }

  /** Seeds the pre-update read for order `o1` at the given status/expiry. */
  function seedOrder(status: string, expiry_date: string) {
    db.responses['orders.select'] = [{ id: 'o1', status, expiry_date, line_items: [] }];
  }

  async function put(body: unknown) {
    return ordersApp.request('/o1', {
      method: 'PUT',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
  }

  it('revives an expired order to draft when the new expiry is today or later', async () => {
    seedOrder('expired', isoFromToday(-30));
    const body = { ...payload(), order_date: isoFromToday(0), expiry_date: isoFromToday(14) };
    const res = await put(body);
    expect(res.status).toBe(200);
    expect(db.updatePayloads.orders?.[0]).toMatchObject({ status: 'draft' });
  });

  it('leaves an expired order expired when the new expiry is still in the past', async () => {
    seedOrder('expired', isoFromToday(-30));
    // A past window that is still valid (expiry not before order date), so
    // the only reason it does not revive is that it remains lapsed.
    const body = { ...payload(), order_date: '2020-01-01', expiry_date: '2020-02-01' };
    const res = await put(body);
    expect(res.status).toBe(200);
    expect(db.updatePayloads.orders?.[0]).not.toHaveProperty('status');
  });

  it('never rewrites the status of a non-expired order', async () => {
    seedOrder('sent', isoFromToday(-30));
    const body = { ...payload(), order_date: isoFromToday(0), expiry_date: isoFromToday(14) };
    const res = await put(body);
    expect(res.status).toBe(200);
    expect(db.updatePayloads.orders?.[0]).not.toHaveProperty('status');
  });
});

describe('GET /api/orders/:id/pdf', () => {
  /** An order carrying one visible and one hidden blind. */
  function seedOrder() {
    const item = (room: string, hidden: boolean) => ({
      item_type: 'blind',
      position: hidden ? 1 : 0,
      room_name: room,
      blinds_type: 'Roller',
      panels: [140],
      height_cm: 200,
      material_name: 'Blackout White',
      cassette_name: 'Standard',
      bottom_rail_name: 'Regular',
      control_name: 'Chain',
      color: 'White',
      title: '',
      description: '',
      note: '',
      attributes: {},
      quantity: 1,
      unit_price: 100,
      line_total: 100,
      base_unit_price: null,
      show_original_price: true,
      addons: [],
      hidden,
    });
    db.responses['orders.select'] = [
      {
        id: 'o1',
        order_number: 'T0703-1',
        order_date: '2026-07-03',
        expiry_date: '2026-07-17',
        status: 'sent',
        subtotal: 100,
        discount_amount: 0,
        taxable_amount: 100,
        tax_amount: 13,
        total: 113,
        public_token: '00000000-0000-4000-8000-000000000000',
        terms_snapshot: 'Terms here',
        customer: { first_name: 'Ada', last_name: 'Lovelace' },
        payments: [],
        line_items: [item('Living Room', false), item('Cellar', true)],
      },
    ];
    db.responses['company_settings.select'] = [
      { company_name: 'Blinds Nisa', logo_url: null, email: 'a@b.c', phone: '', address: '', hst_number: '' },
    ];
  }

  /**
   * The text pdf-lib actually drew.
   *
   * Content streams are Flate-compressed, so searching the raw response
   * bytes finds nothing and would make any "not printed" assertion pass
   * vacuously. Every stream is inflated and concatenated instead; the
   * ones that are not deflate (there are none today) are skipped.
   */
  function drawnText(bytes: Uint8Array): string {
    const buf = Buffer.from(bytes);
    let out = '';
    let from = 0;
    for (;;) {
      const end = buf.indexOf('endstream', from);
      if (end === -1) break;
      const keyword = buf.lastIndexOf('stream', end - 1);
      if (keyword === -1) break;
      // The keyword is followed by an EOL that is NOT part of the data,
      // and the data is followed by one before `endstream`.
      let start = keyword + 'stream'.length;
      if (buf[start] === 0x0d) start += 1;
      if (buf[start] === 0x0a) start += 1;
      let stop = end;
      if (buf[stop - 1] === 0x0a) stop -= 1;
      if (buf[stop - 1] === 0x0d) stop -= 1;
      try {
        out += inflateSync(buf.subarray(start, stop)).toString('latin1');
      } catch {
        // Not a deflate stream — nothing to read here.
      }
      from = end + 'endstream'.length;
    }
    // pdf-lib writes every string as a hex literal (`<48656C6C6F> Tj`),
    // so the drawn words are only readable once those are decoded.
    return out.replace(/<([0-9A-Fa-f]+)>/g, (_m, hex: string) =>
      Buffer.from(hex, 'hex').toString('latin1')
    );
  }

  it('draws visible line items and omits hidden ones', async () => {
    seedOrder();
    const res = await ordersApp.request('/o1/pdf', {}, ENV);
    expect(res.status).toBe(200);
    const text = drawnText(new Uint8Array(await res.arrayBuffer()));
    // The positive assertion is what makes the negative one meaningful:
    // both titles are drawn the same way, so if one is findable in the
    // page content and the other is not, the filter is why.
    expect(text).toContain('Living Room');
    expect(text).not.toContain('Cellar');
  });
});

describe('POST /api/orders/:id/duplicate', () => {
  /** Seeds the source-order read the duplicate route performs. */
  function seedSource() {
    db.responses['orders.select'] = [
      {
        id: 'src',
        order_number: 'T0703-1',
        customer_id: '44444444-4444-4444-8444-444444444444',
        discount_type: 'percent',
        discount_value: 10,
        status: 'installed',
        payments: [{ amount: 500 }],
        line_items: [
          {
            item_type: 'blind',
            position: 0,
            uid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
            room_name: 'Living Room',
            blinds_type: 'Roller',
            panels: [70, 70],
            height_cm: 200,
            material_id: MATERIAL.id,
            cassette_id: CASSETTE.id,
            bottom_rail_id: BOTTOM_RAIL.id,
            control_id: CONTROL.id,
            installation_id: null,
            color: 'White',
            note: '',
            attributes: {},
            quantity: 2,
            hidden: false,
            unit_price: 182,
            base_unit_price: null,
            show_original_price: true,
            addons: [],
          },
        ],
      },
    ];
  }

  it('creates a draft copy priced from the current catalog', async () => {
    seedSource();
    db.orderInsertResults = [{ data: { id: 'new1', order_number: 'T0703-2' } }];
    const res = await ordersApp.request('/src/duplicate', { method: 'POST' }, ENV);
    expect(res.status).toBe(201);
    const orderRow = db.insertPayloads['orders']?.[0] as Record<string, unknown>;
    // Status is left to the column default ('draft') and never sent, so
    // a duplicate of an installed order cannot inherit its stage.
    expect(orderRow.status).toBeUndefined();
    expect(orderRow.customer_id).toBe('44444444-4444-4444-8444-444444444444');
    expect(orderRow.discount_value).toBe(10);
    // 154 material + 28 cassette per blind × 2 = 364, priced by the
    // Worker from the catalog rather than copied from the source row.
    expect(orderRow.subtotal).toBe(364);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0].room_name).toBe('Living Room');
    // Fresh identity — the source order's uid must not be reused.
    expect(rows[0].uid).not.toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    // Nothing from the source order's own history travels.
    expect(db.insertPayloads['payments']).toBeUndefined();
  });

  it('duplicates an incomplete draft, pricing its open blind at 0', async () => {
    // A draft may hold a blind with every open field null/blank (spec
    // 2026-11-02); the copy must carry it over rather than 400.
    seedSource();
    const src = (db.responses['orders.select'][0] as { status: string; line_items: Record<string, unknown>[] });
    src.status = 'draft';
    src.line_items[0] = {
      ...src.line_items[0],
      blinds_type: '',
      panels: [null],
      height_cm: null,
      material_id: null,
      cassette_id: null,
      bottom_rail_id: null,
      control_id: null,
      unit_price: 0,
    };
    db.orderInsertResults = [{ data: { id: 'new1', order_number: 'T0703-2' } }];
    const res = await ordersApp.request('/src/duplicate', { method: 'POST' }, ENV);
    expect(res.status).toBe(201);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0].line_total).toBe(0);
    expect(rows[0].height_cm).toBeNull();
    expect(rows[0].material_id).toBeNull();
  });

  it('404s for an unknown order', async () => {
    db.responses['orders.select'] = [];
    const res = await ordersApp.request('/nope/duplicate', { method: 'POST' }, ENV);
    expect(res.status).toBe(404);
  });

  it('400s with a readable message when a catalog row is gone', async () => {
    seedSource();
    db.responses['materials.select'] = [];
    const res = await ordersApp.request('/src/duplicate', { method: 'POST' }, ENV);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: 'Selected material no longer exists.',
    });
  });
});

describe('per-item price lock (migration 39)', () => {
  const UID_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  const UID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

  /**
   * The blind of `payload()` as it sits in the database after being
   * confirmed: priced at 182/unit from a 55/m2 material, frozen there,
   * and fingerprinted from the inputs that produced it.
   */
  function lockedBlindRow(overrides: Record<string, unknown> = {}) {
    const row = {
      id: 'li1',
      uid: UID_A,
      position: 0,
      hidden: false,
      item_type: 'blind',
      blinds_type: 'Roller',
      panels: [70, 70],
      height_cm: 200,
      material_id: MATERIAL.id,
      material_name: MATERIAL.name,
      material_price_per_sqm: 55,
      cassette_id: CASSETTE.id,
      cassette_name: CASSETTE.name,
      cassette_price_per_m: 20,
      cassette_price_basis: 'per_m',
      bottom_rail_id: BOTTOM_RAIL.id,
      bottom_rail_name: BOTTOM_RAIL.name,
      bottom_rail_price_per_m: 0,
      bottom_rail_price_basis: 'per_m',
      control_id: CONTROL.id,
      control_name: CONTROL.name,
      control_price_per_item: 0,
      control_price_basis: 'per_panel',
      installation_id: null,
      installation_name: null,
      installation_price_per_item: null,
      installation_price_basis: null,
      attributes: {},
      quantity: 2,
      unit_price: 182,
      base_unit_price: null,
      addons: [],
      preset_id: null,
      ...overrides,
    };
    return {
      ...row,
      locked_base_price: 182,
      locked_inputs_fingerprint: pricingFingerprint(lockInputFromRow(row)),
    };
  }

  /** The preset of `payload()`, frozen at its typed 25. */
  function lockedPresetRow() {
    const row = {
      id: 'li2',
      uid: UID_B,
      position: 1,
      hidden: false,
      item_type: 'preset',
      preset_id: null,
      description: 'Installation',
      attributes: {},
      quantity: 1,
      unit_price: 25,
      base_unit_price: null,
      addons: [],
    };
    return {
      ...row,
      locked_base_price: 25,
      locked_inputs_fingerprint: pricingFingerprint(lockInputFromRow(row)),
    };
  }

  /** Seeds the pre-update read of order `o1` at the given status. */
  function seedExisting(status: string, rows: Record<string, unknown>[]) {
    db.responses['orders.select'] = [
      { id: 'o1', status, expiry_date: '2026-07-17', line_items: rows },
    ];
  }

  /** `payload()` with each item carrying the uid it came back with. */
  function editPayload() {
    const body = payload();
    (body.line_items[0] as Record<string, unknown>).uid = UID_A;
    (body.line_items[1] as Record<string, unknown>).uid = UID_B;
    return body;
  }

  async function put(body: unknown) {
    return ordersApp.request('/o1', {
      method: 'PUT',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);
  }

  /** The rows the save inserted, in position order. */
  function savedRows(): Record<string, number | string | null>[] {
    return (db.insertPayloads['line_items']?.[0] ?? []) as Record<string, number | string | null>[];
  }

  it('keeps the confirmed price when the catalog price has since changed', async () => {
    seedExisting('awaiting_payment', [lockedBlindRow(), lockedPresetRow()]);
    // The material doubled in Settings after confirmation. A live-priced
    // save would charge 154 -> 308 on the material leg.
    db.responses['materials.select'] = [{ ...MATERIAL, price_per_sqm: 110 }];
    const res = await put(editPayload());
    expect(res.status).toBe(200);
    const [blind] = savedRows();
    expect(blind.unit_price).toBe(182);
    expect(blind.line_total).toBe(364);
    // The rate that EXPLAINS the frozen price travels with it.
    expect(blind.material_price_per_sqm).toBe(55);
    expect(blind.locked_base_price).toBe(182);
    // Totals follow the frozen prices: 364 + 25 = 389, less 10%.
    const orderRow = db.updatePayloads['orders']?.[0] as Record<string, number>;
    expect(orderRow.subtotal).toBe(389);
    expect(orderRow.total).toBe(395.61);
  });

  it('re-prices and re-locks only the item whose inputs were edited', async () => {
    seedExisting('awaiting_payment', [lockedBlindRow(), lockedPresetRow()]);
    db.responses['materials.select'] = [{ ...MATERIAL, price_per_sqm: 110 }];
    const body = editPayload();
    // A taller blind: the fingerprint no longer matches, so this item is
    // priced from today's catalog - 1.4 x 2.2 x 110 = 338.8, + 28 cassette.
    (body.line_items[0] as Record<string, unknown>).height_cm = 220;
    const res = await put(body);
    expect(res.status).toBe(200);
    const [blind, preset] = savedRows();
    expect(blind.unit_price).toBe(366.8);
    expect(blind.material_price_per_sqm).toBe(110);
    expect(blind.locked_base_price).toBe(366.8);
    // Its neighbour was not touched, so its price did not move.
    expect(preset.unit_price).toBe(25);
    expect(preset.locked_base_price).toBe(25);
  });

  it('still applies quantity, add-ons and the override on top of a frozen price', async () => {
    seedExisting('awaiting_payment', [lockedBlindRow(), lockedPresetRow()]);
    const body = editPayload();
    (body.line_items[0] as Record<string, unknown>).quantity = 3;
    (body.line_items[0] as Record<string, unknown>).addons = [{ label: 'Rush', price: 40 }];
    (body.line_items[0] as Record<string, unknown>).unit_price_override = 150;
    const res = await put(body);
    expect(res.status).toBe(200);
    const [blind] = savedRows();
    expect(blind.unit_price).toBe(150);
    // The struck-through "was" figure is the FROZEN price, not a re-calc.
    expect(blind.base_unit_price).toBe(182);
    expect(blind.line_total).toBe(490);
    expect(blind.locked_base_price).toBe(182);
  });

  it('saves a locked item whose catalog option has since been deleted', async () => {
    seedExisting('awaiting_payment', [lockedBlindRow(), lockedPresetRow()]);
    db.responses['materials.select'] = [];
    const res = await put(editPayload());
    expect(res.status).toBe(200);
    expect(savedRows()[0].unit_price).toBe(182);
  });

  describe('Dual Shades display-only back colour', () => {
    const DUAL_ID = '88888888-8888-4888-8888-888888888883';
    const BACK_ID = '99999999-9999-4999-8999-999999999991';
    const frozen = {
      back_material_id: BACK_ID,
      back_material_name: 'Linen Grey',
      back_material_price_per_sqm: 45,
      back_color: 'Grey',
    };

    /** A confirmed Dual line (frozen at 220/unit) plus the editable payload for it. */
    function seedDual() {
      const row = lockedBlindRow({ blinds_type: 'Dual Shades', panels: [100], attributes: frozen, color: 'White' });
      const locked = {
        ...row,
        locked_base_price: 220,
        unit_price: 220,
        locked_inputs_fingerprint: pricingFingerprint(
          lockInputFromRow({ ...row, locked_base_price: 220, unit_price: 220 })
        ),
      };
      seedExisting('awaiting_payment', [locked, lockedPresetRow()]);
      db.responses['blind_types.select'] = [
        ...(db.responses['blind_types.select'] ?? []),
        { id: DUAL_ID, name: 'Dual Shades' },
      ];
      const body = editPayload();
      Object.assign(body.line_items[0] as Record<string, unknown>, {
        blinds_type: 'Dual Shades',
        panels: [100],
        color: 'White',
        attributes: { back_material_id: BACK_ID, back_color: 'Grey' },
      });
      return body;
    }

    it('writes a changed back colour and keeps the frozen price and snapshots', async () => {
      const body = seedDual();
      ((body.line_items[0] as Record<string, unknown>).attributes as Record<string, unknown>).back_color = 'Charcoal';
      const res = await put(body);
      expect(res.status).toBe(200);
      const [blind] = savedRows();
      expect(blind.locked_base_price).toBe(220);
      expect(blind.unit_price).toBe(220);
      expect(blind.attributes).toEqual({ ...frozen, back_color: 'Charcoal' });
    });

    it('drops the back colour when the consultant clears it', async () => {
      const body = seedDual();
      (body.line_items[0] as Record<string, unknown>).attributes = { back_material_id: BACK_ID };
      const res = await put(body);
      expect(res.status).toBe(200);
      const [blind] = savedRows();
      expect(blind.locked_base_price).toBe(220);
      expect(blind.attributes).toEqual({
        back_material_id: BACK_ID,
        back_material_name: 'Linen Grey',
        back_material_price_per_sqm: 45,
      });
    });
  });

  it('prices an item added after confirmation from the current catalog, then locks it', async () => {
    seedExisting('awaiting_payment', [lockedBlindRow(), lockedPresetRow()]);
    const body = editPayload();
    body.line_items.push({
      item_type: 'custom',
      title: 'Extra',
      description: 'Trim',
      quantity: 1,
      unit_price: 30,
    } as never);
    const res = await put(body);
    expect(res.status).toBe(200);
    const added = savedRows()[2];
    expect(added.unit_price).toBe(30);
    expect(added.locked_base_price).toBe(30);
    expect(added.locked_inputs_fingerprint).toEqual(expect.any(String));
  });

  it('holds the quoted price on a SENT estimate, before any confirmation', async () => {
    seedExisting('sent', [lockedBlindRow(), lockedPresetRow()]);
    db.responses['materials.select'] = [{ ...MATERIAL, price_per_sqm: 110 }];
    const res = await put(editPayload());
    expect(res.status).toBe(200);
    expect(savedRows()[0].unit_price).toBe(182);
  });

  it('leaves a DRAFT order live-priced', async () => {
    seedExisting('draft', [lockedBlindRow(), lockedPresetRow()]);
    db.responses['materials.select'] = [{ ...MATERIAL, price_per_sqm: 110 }];
    const res = await put(editPayload());
    expect(res.status).toBe(200);
    const [blind] = savedRows();
    // 1.4 x 2.0 x 110 = 308 + 28 cassette.
    expect(blind.unit_price).toBe(336);
    expect(blind.locked_base_price).toBeNull();
    expect(blind.locked_inputs_fingerprint).toBeNull();
  });

  it('returns a revived estimate to live pricing in the same save', async () => {
    // Expired + a new expiry today-or-later means the order goes back to
    // `draft`: a fresh quote, priced from today's catalog.
    const future = torontoDateISO(30);
    seedExisting('expired', [lockedBlindRow(), lockedPresetRow()]);
    db.responses['materials.select'] = [{ ...MATERIAL, price_per_sqm: 110 }];
    const body = editPayload();
    body.expiry_date = future;
    body.order_date = torontoDateISO();
    const res = await put(body);
    expect(res.status).toBe(200);
    const [blind] = savedRows();
    expect(blind.unit_price).toBe(336);
    expect(blind.locked_base_price).toBeNull();
  });

  it('freezes every item when the order is confirmed', async () => {
    db.responses['orders.select'] = [{ id: 'o1', status: 'sent' }];
    db.responses['line_items.select'] = [
      {
        id: 'li1',
        item_type: 'blind',
        blinds_type: 'Roller',
        panels: [70, 70],
        height_cm: 200,
        material_id: MATERIAL.id,
        cassette_id: CASSETTE.id,
        bottom_rail_id: BOTTOM_RAIL.id,
        control_id: CONTROL.id,
        installation_id: null,
        attributes: {},
        unit_price: 182,
        base_unit_price: null,
      },
      // Overridden: the CALCULATED figure is what freezes, or the
      // override would be applied twice on the next save.
      { id: 'li2', item_type: 'custom', preset_id: null, attributes: {}, unit_price: 20, base_unit_price: 25 },
    ];
    const res = await ordersApp.request('/o1/confirm', { method: 'POST' }, ENV);
    expect(res.status).toBe(200);
    const writes = (db.updatePayloads['line_items'] ?? []) as Record<string, unknown>[];
    // Confirming writes two kinds of row: the freeze, and the
    // migration-48 quoted stamp beside it. Each assertion names its own.
    const locks = writes.filter((w) => 'locked_base_price' in w);
    expect(locks.map((w) => w.locked_base_price)).toEqual([182, 25]);
    expect(locks.every((w) => typeof w.locked_inputs_fingerprint === 'string')).toBe(true);
    expect(
      writes.filter((w) => 'quoted_base_price' in w).map((w) => w.quoted_base_price)
    ).toEqual([182, 25]);
  });

  it('keeps a catalog-priced preset at its confirmed figure', async () => {
    const PRESET_ID = '99999999-9999-4999-8999-999999999999';
    const row = {
      id: 'li3',
      uid: UID_B,
      position: 0,
      hidden: false,
      item_type: 'preset',
      preset_id: PRESET_ID,
      description: 'Installation',
      attributes: {},
      quantity: 1,
      // A preset with provenance is priced from its catalog row, so the
      // typed figure is NOT one of its inputs — the fingerprint must
      // ignore it on both sides or the lock would never hold.
      unit_price: 75,
      base_unit_price: null,
      addons: [],
    };
    seedExisting('awaiting_payment', [
      { ...row, locked_base_price: 75, locked_inputs_fingerprint: pricingFingerprint(lockInputFromRow(row)) },
    ]);
    // The catalog preset has doubled since the order was confirmed.
    db.responses['preset_line_items.select'] = [
      { id: PRESET_ID, name: 'Installation', unit_price: 150 },
    ];
    const body = payload() as unknown as { line_items: unknown[] };
    body.line_items = [
      {
        item_type: 'preset',
        preset_id: PRESET_ID,
        title: '',
        description: 'Installation',
        quantity: 1,
        uid: UID_B,
      },
    ];
    const res = await put(body);
    expect(res.status).toBe(200);
    expect(savedRows()[0].unit_price).toBe(75);
  });

  it('keeps the locks when a confirmation is reversed', async () => {
    // Back to `sent`, where the customer still holds the estimate that
    // quoted these prices — reversing the confirmation is not a re-quote.
    db.responses['orders.select'] = [{ id: 'o1', status: 'awaiting_payment' }];
    const res = await ordersApp.request('/o1/unconfirm', { method: 'POST' }, ENV);
    expect(res.status).toBe(200);
    const writes = (db.updatePayloads['line_items'] ?? []) as Record<string, unknown>[];
    expect(writes).not.toContainEqual({
      locked_base_price: null,
      locked_inputs_fingerprint: null,
      quoted_base_price: null,
      quoted_notice_ack_base: null,
    });
  });

  /**
   * A blind type that has just been given its FIRST installation option.
   * Every estimate already quoted on that type carries no installation
   * id, so the live scoping rule would refuse to save them — which is
   * what `prior` grandfathering exists to prevent.
   */
  function requireInstallationOnRoller() {
    db.responses['installation_option_blind_types.select'] = [
      { installation_option_id: INSTALL.id, blind_type_id: TYPE_ROLLER.id },
    ];
  }

  /** `lockedBlindRow` as a row saved BEFORE migration 39: no lock at all. */
  function preLockBlindRow(overrides: Record<string, unknown> = {}) {
    return {
      ...lockedBlindRow(overrides),
      locked_base_price: null,
      locked_inputs_fingerprint: null,
    };
  }

  /** `editPayload()` reduced to its blind, as a mutable row list. */
  function blindOnlyPayload() {
    const body = editPayload();
    const items = body.line_items as unknown as Record<string, unknown>[];
    items.length = 1;
    return { body, items };
  }

  it('saves a pre-lock row whose type has since gained an installation option', async () => {
    requireInstallationOnRoller();
    seedExisting('sent', [preLockBlindRow()]);
    const { body } = blindOnlyPayload();
    const res = await put(body);
    expect(res.status).toBe(200);
    // Saved as it was quoted: no installation id, and so no installation
    // charge in the price it was sent at.
    const [blind] = savedRows();
    expect(blind.installation_id).toBeNull();
    expect(blind.unit_price).toBe(182);
  });

  it('still demands the new option on an item added since the send', async () => {
    requireInstallationOnRoller();
    seedExisting('sent', [lockedBlindRow()]);
    const { body, items } = blindOnlyPayload();
    // No uid: this line was never quoted, so it is quoted now and the
    // formula would otherwise price it with no installation charge.
    const fresh = { ...(payload().line_items[0] as Record<string, unknown>) };
    delete fresh.uid;
    items.push(fresh);
    const res = await put(body);
    expect(res.status).toBe(400);
    // The completeness rule's wording (spec 2026-11-02), which now owns
    // "a used slot left empty".
    expect(((await res.json()) as { error: string }).error).toContain(
      'choose an installation option'
    );
  });

  it('demands the new option on a sent item whose lock the edit broke', async () => {
    requireInstallationOnRoller();
    seedExisting('sent', [lockedBlindRow()]);
    const { body, items } = blindOnlyPayload();
    // Editing a pricing input re-quotes this one item, so it has to
    // satisfy today's requirements — the documented door in priceLock.ts.
    items[0].height_cm = 240;
    const res = await put(body);
    expect(res.status).toBe(400);
  });

  it('demands the new option on a draft, however long it has existed', async () => {
    // A draft is never grandfathered. Since spec 2026-11-02 a draft may
    // SAVE an item with a used slot left open, so "demanded" means the
    // item is stored INCOMPLETE — at $0, and gated out of draft — rather
    // than priced as it was quoted, which a pre-lock row on a sent order
    // would be (see the test above).
    requireInstallationOnRoller();
    seedExisting('draft', [preLockBlindRow()]);
    const { body } = blindOnlyPayload();
    const res = await put(body);
    expect(res.status).toBe(200);
    const [blind] = savedRows();
    expect(blind.installation_id).toBeNull();
    expect(blind.line_total).toBe(0);
  });

  it('carries quoted_base_price across the save, by uid', async () => {
    seedExisting('sent', [
      { ...lockedBlindRow(), quoted_base_price: 170 },
      { ...lockedPresetRow(), quoted_base_price: 25 },
    ]);
    const res = await put(editPayload());
    expect(res.status).toBe(200);
    expect(savedRows().map((r) => r.quoted_base_price)).toEqual([170, 25]);
  });

  it('leaves the quoted stamp null for an item the order has never seen', async () => {
    seedExisting('sent', [{ ...lockedBlindRow(), quoted_base_price: 170 }]);
    const { body, items } = blindOnlyPayload();
    items.push({ item_type: 'preset', description: 'Extra', quantity: 1, unit_price: 40 });
    const res = await put(body);
    expect(res.status).toBe(200);
    expect(savedRows().map((r) => r.quoted_base_price)).toEqual([170, null]);
  });

  it('drops the quoted stamp when a lapsed estimate is revived to draft', async () => {
    db.responses['orders.select'] = [
      { id: 'o1', status: 'expired', expiry_date: '2026-07-17', line_items: [lockedBlindRow()] },
    ];
    const { body } = blindOnlyPayload();
    body.expiry_date = torontoDateISO(14);
    body.order_date = torontoDateISO();
    const res = await put(body);
    expect(res.status).toBe(200);
    expect(savedRows()[0].quoted_base_price).toBeNull();
    expect(db.updatePayloads['orders']?.[0]).toMatchObject({ status: 'draft', quoted_total: null });
  });

  it('drops the order-total dismissal on every save but keeps the stamp', async () => {
    // A dismissed total notice stays quiet only until the next save.
    seedExisting('sent', [{ ...lockedBlindRow(), quoted_base_price: 170 }]);
    const res = await put(blindOnlyPayload().body);
    expect(res.status).toBe(200);
    const write = db.updatePayloads['orders']?.[0] as Record<string, unknown>;
    expect(write).toMatchObject({ quoted_notice_ack_total: null });
    expect('quoted_total' in write).toBe(false);
  });

  /** `POST /:id/dismiss-price-notice`, with an optional uid. */
  async function dismiss(body?: Record<string, unknown>) {
    return ordersApp.request(
      '/o1/dismiss-price-notice',
      body === undefined
        ? { method: 'POST' }
        : {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
      ENV
    );
  }

  it("dismisses one item's notice at the figure the ORDER holds", async () => {
    seedExisting('sent', [{ ...lockedBlindRow(), quoted_base_price: 170 }]);
    const res = await dismiss({ uid: UID_A });
    expect(res.status).toBe(200);
    // 182 is the row's own calculated price, not anything the client sent.
    expect(db.updatePayloads['line_items']).toEqual([{ quoted_notice_ack_base: 182 }]);
  });

  it("dismisses the order total's notice when no uid is given", async () => {
    db.responses['orders.select'] = [
      { id: 'o1', status: 'sent', total: 205.66, line_items: [lockedBlindRow()] },
    ];
    const res = await dismiss();
    expect(res.status).toBe(200);
    expect(db.updatePayloads['orders']).toEqual([{ quoted_notice_ack_total: 205.66 }]);
    expect(db.updatePayloads['line_items']).toBeUndefined();
  });

  it('refuses a client-supplied figure', async () => {
    // AI_GUIDELINES §1: a client that could name the figure could
    // silence a notice about a price it had made up.
    seedExisting('sent', [lockedBlindRow()]);
    const res = await dismiss({ uid: UID_A, base: 1 });
    expect(res.status).toBe(400);
    expect(db.updatePayloads['line_items']).toBeUndefined();
  });

  it('404s on a uid the order does not have', async () => {
    seedExisting('sent', [lockedBlindRow()]);
    const res = await dismiss({ uid: UID_B });
    expect(res.status).toBe(404);
  });

  it('carries the acknowledgement across the save with the stamp', async () => {
    seedExisting('sent', [
      { ...lockedBlindRow(), quoted_base_price: 170, quoted_notice_ack_base: 182 },
      { ...lockedPresetRow(), quoted_base_price: 25 },
    ]);
    const res = await put(editPayload());
    expect(res.status).toBe(200);
    expect(savedRows().map((r) => r.quoted_notice_ack_base)).toEqual([182, null]);
  });

  it('clears the acknowledgement when the estimate is sent again', async () => {
    seedSendable();
    await withResendStubbed(async () => {
      const res = await ordersApp.request('/o1/mark-sent', { method: 'POST' }, ENV);
      expect(res.status).toBe(200);
    });
    const items = (db.updatePayloads['line_items'] ?? []) as Record<string, unknown>[];
    expect(items.filter((w) => 'quoted_base_price' in w)).toEqual([
      { quoted_base_price: 182, quoted_notice_ack_base: null },
    ]);
    expect((db.updatePayloads['orders'] ?? []) as unknown[]).toContainEqual({
      quoted_total: 205.66,
      quoted_notice_ack_total: null,
    });
  });

  /** A draft order ready to be sent, with one unlocked blind on it. */
  function seedSendable() {
    db.responses['orders.select'] = [
      {
        id: 'o1',
        status: 'draft',
        order_number: 'F0307-900',
        order_date: torontoDateISO(),
        expiry_date: torontoDateISO(14),
        subtotal: 182, discount_amount: 0, taxable_amount: 182, tax_amount: 23.66, total: 205.66,
        public_token: null,
        terms_snapshot: null,
        line_items: [],
        payments: [],
        customer: {
          first_name: 'A', last_name: 'B', email: 'a@example.com', phone: '',
          shipping_address_line1: '', shipping_address_line2: '', shipping_city: '',
          shipping_province: '', shipping_postal_code: '', billing_same_as_shipping: true,
          billing_address_line1: '', billing_address_line2: '', billing_city: '',
          billing_province: '', billing_postal_code: '',
        },
      },
    ];
    db.responses['company_settings.select'] = [
      { company_name: 'Blinds Nisa', logo_url: null, email: 'x@y.z', phone: '', address: '', hst_number: '', terms_and_conditions: 'T&C', default_expiry_days: 14 },
    ];
    // The unlocked row `freezeOrderPrices` reads (it filters on
    // `locked_base_price is null`, which the fake client ignores).
    db.responses['line_items.select'] = [
      {
        id: 'li1',
        item_type: 'blind',
        blinds_type: 'Roller',
        panels: [70, 70],
        height_cm: 200,
        material_id: MATERIAL.id,
        cassette_id: CASSETTE.id,
        bottom_rail_id: BOTTOM_RAIL.id,
        control_id: CONTROL.id,
        installation_id: null,
        attributes: {},
        unit_price: 182,
        base_unit_price: null,
      },
    ];
  }

  /** Runs `fn` with Resend intercepted so no mail is attempted. */
  async function withResendStubbed(fn: () => Promise<void>) {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).includes('api.resend.com')) {
        return new Response(JSON.stringify({ id: 'email_1' }), { status: 200 });
      }
      return realFetch(url as never, init as never);
    }) as typeof fetch;
    try {
      await fn();
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  it('freezes the prices when the estimate is marked sent without an email', async () => {
    seedSendable();
    await withResendStubbed(async () => {
      const res = await ordersApp.request('/o1/mark-sent', { method: 'POST' }, ENV);
      expect(res.status).toBe(200);
    });
    const writes = (db.updatePayloads['line_items'] ?? []) as Record<string, unknown>[];
    expect(
      writes.filter((w) => 'locked_base_price' in w).map((w) => w.locked_base_price)
    ).toEqual([182]);
  });

  it('releases the locks only on a revert all the way to draft', async () => {
    db.responses['orders.select'] = [{ id: 'o1', status: 'ready' }];
    const toSent = await ordersApp.request(
      '/o1/status',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: 'sent' }) },
      ENV
    );
    expect(toSent.status).toBe(200);
    expect((db.updatePayloads['line_items'] ?? []) as unknown[]).not.toContainEqual({
      locked_base_price: null,
      locked_inputs_fingerprint: null,
      quoted_base_price: null,
      quoted_notice_ack_base: null,
    });

    db.updatePayloads = {};
    db.responses['orders.select'] = [{ id: 'o1', status: 'ready' }];
    const toDraft = await ordersApp.request(
      '/o1/status',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: 'draft' }) },
      ENV
    );
    expect(toDraft.status).toBe(200);
    expect((db.updatePayloads['line_items'] ?? []) as unknown[]).toContainEqual({
      locked_base_price: null,
      locked_inputs_fingerprint: null,
      quoted_base_price: null,
      quoted_notice_ack_base: null,
    });
  });

  /** The `order_revisions` rows the routes inserted, in order. */
  const revisionInserts = () =>
    (db.insertPayloads['order_revisions'] ?? []) as Array<Record<string, unknown>>;

  /** `POST /o1/status` to the given stage. */
  const jumpTo = (to: string) =>
    ordersApp.request(
      '/o1/status',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to }) },
      ENV
    );

  it('mark-sent records a manual revision', async () => {
    seedSendable();
    await withResendStubbed(async () => {
      const res = await ordersApp.request('/o1/mark-sent', { method: 'POST' }, ENV);
      expect(res.status).toBe(200);
    });
    expect(revisionInserts()).toHaveLength(1);
    expect(revisionInserts()[0]).toMatchObject({
      order_id: 'o1',
      rev_no: 1,
      source_kind: 'manual',
      total: 205.66,
    });
  });

  it('status jump to awaiting_payment on a never-sent draft records a stage revision', async () => {
    db.responses['orders.select'] = [
      {
        id: 'o1',
        status: 'draft',
        sent_at: null,
        confirmed_at: null,
        installed_at: null,
        total: 205.66,
        line_items: [],
      },
    ];
    const res = await jumpTo('awaiting_payment');
    expect(res.status).toBe(200);
    expect(revisionInserts()).toHaveLength(1);
    expect(revisionInserts()[0]).toMatchObject({
      order_id: 'o1',
      rev_no: 1,
      source_kind: 'stage',
    });
  });

  it('reverting to draft keeps revisions but clears quoted_total', async () => {
    db.responses['orders.select'] = [
      { id: 'o1', status: 'sent', sent_at: '2026-08-01T00:00:00.000Z', confirmed_at: null, installed_at: null },
    ];
    const res = await jumpTo('draft');
    expect(res.status).toBe(200);
    // History survives: nothing is deleted from, or added to, the table.
    expect(db.calls).not.toContain('order_revisions.delete');
    expect(revisionInserts()).toHaveLength(0);
    expect(db.updatePayloads['orders']).toContainEqual({
      quoted_total: null,
      quoted_notice_ack_total: null,
    });
  });
});

describe('order edit requests (staff side)', () => {
  const OPEN = {
    id: 'req-1',
    order_id: 'o1',
    message: 'Can the kitchen blind be cordless?',
    created_at: '2026-08-26T10:00:00.000Z',
    resolved_at: null,
  };
  const HANDLED = {
    id: 'req-0',
    order_id: 'o1',
    message: 'Earlier ask',
    created_at: '2026-08-20T10:00:00.000Z',
    resolved_at: '2026-08-21T10:00:00.000Z',
  };

  const post = (path: string) => ordersApp.request(path, { method: 'POST' }, ENV);

  it('lists an order\'s requests, resolved ones included', async () => {
    db.responses['order_edit_requests.select'] = [OPEN, HANDLED];
    const res = await ordersApp.request('/o1/edit-requests', {}, ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string }> };
    expect(body.data.map((r) => r.id)).toEqual(['req-1', 'req-0']);
  });

  it('returns an empty list rather than 404 for an order with none', async () => {
    db.responses['order_edit_requests.select'] = [];
    const res = await ordersApp.request('/o1/edit-requests', {}, ENV);
    expect(res.status).toBe(200);
    expect((await res.json()) as { data: unknown[] }).toEqual({ data: [] });
  });

  it('stamps resolved_at, logs the event, and returns the refreshed list', async () => {
    db.responses['order_edit_requests.update'] = [{ id: 'req-1' }];
    db.responses['order_edit_requests.select'] = [{ ...OPEN, resolved_at: '2026-08-26T12:00:00.000Z' }];

    const res = await post('/o1/edit-requests/req-1/resolve');
    expect(res.status).toBe(200);

    const payload = (db.updatePayloads['order_edit_requests'] ?? [])[0] as { resolved_at: string };
    expect(payload.resolved_at).toEqual(expect.any(String));

    // Resolving is a staff action, so the trail entry is attributed as one.
    expect(db.insertPayloads['order_logs']).toHaveLength(1);
    expect((db.insertPayloads['order_logs'][0] as { message: string; source?: string }).message)
      .toBe('Change request marked resolved.');

    const body = (await res.json()) as { data: Array<{ resolved_at: string | null }> };
    expect(body.data[0].resolved_at).toBe('2026-08-26T12:00:00.000Z');
  });

  it('404s when the request does not belong to this order', async () => {
    // Guarded UPDATE matches nothing, and neither does the follow-up read.
    db.responses['order_edit_requests.update'] = [];
    db.responses['order_edit_requests.select'] = [];
    const res = await post('/o1/edit-requests/req-9/resolve');
    expect(res.status).toBe(404);
    expect(db.insertPayloads['order_logs']).toBeUndefined();
  });

  it('409s when the request was already resolved', async () => {
    db.responses['order_edit_requests.update'] = [];
    db.responses['order_edit_requests.select'] = [HANDLED];
    const res = await post('/o1/edit-requests/req-0/resolve');
    expect(res.status).toBe(409);
    expect((await res.json()) as { error: string }).toEqual({
      error: 'That change request has already been resolved.',
    });
    expect(db.insertPayloads['order_logs']).toBeUndefined();
  });
});

describe('DELETE /api/orders/:id', () => {
  /** An e-Transfer that was applied to the order being deleted. */
  const APPLIED = { id: 'et-1', payment_id: 'pay-1' };

  const del = (path: string) => ordersApp.request(path, { method: 'DELETE' }, ENV);

  it('404s for an order that does not exist, touching nothing', async () => {
    db.responses['orders.select'] = [];
    const res = await del('/o1');
    expect(res.status).toBe(404);
    expect(db.calls).not.toContain('orders.delete');
    expect(db.updatePayloads['etransfers']).toBeUndefined();
  });

  it('releases applied e-Transfers to the pending inbox before deleting', async () => {
    db.responses['orders.select'] = [{ id: 'o1' }];
    db.responses['etransfers.select'] = [APPLIED];

    const res = await del('/o1');
    expect(res.status).toBe(200);
    expect((await res.json()) as { data: { id: string } }).toEqual({ data: { id: 'o1' } });

    // Unlinked AND back to pending: an 'applied' row with no order and no
    // payment is invisible to /payments/pending and to every order page.
    expect(db.updatePayloads['etransfers']).toEqual([
      { status: 'pending', order_id: null, payment_id: null },
    ]);
    // The release has to happen while the link still exists — the FK is
    // ON DELETE SET NULL, so after the delete there is nothing to find.
    expect(db.calls.indexOf('etransfers.update')).toBeLessThan(db.calls.indexOf('orders.delete'));
  });

  it('deletes an order with no e-Transfers without writing to the inbox', async () => {
    db.responses['orders.select'] = [{ id: 'o1' }];
    db.responses['etransfers.select'] = [];

    const res = await del('/o1');
    expect(res.status).toBe(200);
    expect(db.calls).toContain('orders.delete');
    expect(db.updatePayloads['etransfers']).toBeUndefined();
  });

  it('re-applies the released e-Transfers when the delete fails', async () => {
    db.responses['orders.select'] = [{ id: 'o1' }];
    db.responses['etransfers.select'] = [APPLIED];
    db.opErrors['orders.delete'] = { message: 'update or delete violates foreign key' };

    const res = await del('/o1');
    expect(res.status).toBe(500);
    expect((await res.json()) as { error: string }).toEqual({
      error: 'update or delete violates foreign key',
    });

    // The order survived, so the transfer must go back to it — otherwise
    // it sits in the pending inbox inviting the same money to be recorded
    // twice against an order that is still there.
    expect(db.updatePayloads['etransfers']).toEqual([
      { status: 'pending', order_id: null, payment_id: null },
      { status: 'applied', order_id: 'o1', payment_id: 'pay-1' },
    ]);
  });
});

describe('POST /api/orders — title', () => {
  const post = (body: unknown) =>
    ordersApp.request('/', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    }, ENV);

  it('stores a trimmed title', async () => {
    db.orderInsertResults = [{ data: { id: 't1' } }];
    const res = await post({ ...payload(), title: '  Option A  ' });
    expect(res.status).toBe(201);
    expect((db.insertPayloads['orders']?.[0] as Record<string, unknown>).title).toBe('Option A');
  });

  it('stores a blank title as null', async () => {
    db.orderInsertResults = [{ data: { id: 't2' } }];
    await post({ ...payload(), title: '' });
    expect((db.insertPayloads['orders']?.[0] as Record<string, unknown>).title).toBeNull();
  });

  it('stores null when no title is sent', async () => {
    db.orderInsertResults = [{ data: { id: 't3' } }];
    await post(payload());
    expect((db.insertPayloads['orders']?.[0] as Record<string, unknown>).title).toBeNull();
  });

  it('rejects a title over 120 characters', async () => {
    const res = await post({ ...payload(), title: 'x'.repeat(121) });
    expect(res.status).toBe(400);
  });

  it('still rejects client-supplied money next to a title', async () => {
    const res = await post({ ...payload(), title: 'A', total: 1 });
    expect(res.status).toBe(400);
  });
});

describe('GET /api/orders/grouped', () => {
  const r = (id: string, customer_id: string, created_at: string, status = 'sent') => ({
    id, customer_id, created_at, status, total: 100, payments: [{ amount: 40 }],
    customer: { id: customer_id, first_name: customer_id, last_name: '', email: '', phone: '' },
  });

  it('groups by customer, newest estimate first, with amount_paid', async () => {
    db.responses['orders.select'] = [
      r('o1', 'alice', '2026-10-01T00:00:00Z'),
      r('o2', 'bob', '2026-10-05T00:00:00Z'),
      r('o3', 'alice', '2026-10-03T00:00:00Z'),
    ];
    const res = await ordersApp.request('/grouped?status=all', {}, ENV);
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: Array<{ customer: { id: string }; orders: Array<{ id: string; amount_paid: number }> }> };
    expect(data.map((g) => g.customer.id)).toEqual(['bob', 'alice']);
    expect(data[1].orders.map((o) => o.id)).toEqual(['o3', 'o1']);
    expect(data[0].orders[0].amount_paid).toBe(40);
  });

  it('filters the confirmed tab to confirmed stages', async () => {
    db.responses['orders.select'] = [];
    await ordersApp.request('/grouped?status=confirmed', {}, ENV);
    expect(db.filters).toContainEqual(['orders', 'in', ['status', ['awaiting_payment', 'in_progress', 'ready', 'installed']]]);
  });

  it('400s an unknown tab', async () => {
    expect((await ordersApp.request('/grouped?status=ready', {}, ENV)).status).toBe(400);
  });

  it('is not swallowed by /:id', async () => {
    db.responses['orders.select'] = [];
    await ordersApp.request('/grouped', {}, ENV);
    expect(db.filters).not.toContainEqual(['orders', 'eq', ['id', 'grouped']]);
  });
});

describe('GET /api/orders?status=confirmed', () => {
  it('selects every confirmed stage', async () => {
    db.responses['orders.select'] = [];
    const res = await ordersApp.request('/?status=confirmed', {}, ENV);
    expect(res.status).toBe(200);
    expect(db.filters).toContainEqual(['orders', 'in', ['status', ['awaiting_payment', 'in_progress', 'ready', 'installed']]]);
  });
});

describe('GET /api/orders/by-number/:orderNumber', () => {
  it('loads the order by its number, not as an id', async () => {
    db.responses['orders.select'] = [{ id: 'o1', order_number: 'M2010-126', status: 'draft', expiry_date: '2099-01-01', payments: [{ amount: 10 }] }];
    const res = await ordersApp.request('/by-number/M2010-126', {}, ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data.id).toBe('o1');
    expect(body.data.amount_paid).toBe(10);
    expect(db.filters).toContainEqual(['orders', 'eq', ['order_number', 'M2010-126']]);
    expect(db.filters).not.toContainEqual(['orders', 'eq', ['id', 'by-number']]);
  });

  it('404s for an unknown number', async () => {
    db.responses['orders.select'] = [];
    expect((await ordersApp.request('/by-number/Z0101-126', {}, ENV)).status).toBe(404);
  });

  it('400s for a malformed number', async () => {
    expect((await ordersApp.request('/by-number/bad%20number!', {}, ENV)).status).toBe(400);
  });
});

describe('restore a revision (migration 50, Design decision 8)', () => {
  const UID_A = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
  const UID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  const REV1_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';

  /**
   * The blind as stored at a send, locked at the figure it was priced at
   * from `ratePerSqm` (cassette 20/m x 1.4 m = 28 on top) and
   * fingerprinted from its own inputs, as `freezeOrderPrices` leaves it.
   */
  function blindRow(heightCm: number, ratePerSqm: number) {
    const unit = Math.round((1.4 * (heightCm / 100) * ratePerSqm + 28) * 100) / 100;
    const row = {
      id: 'li1',
      uid: UID_A,
      position: 0,
      hidden: false,
      item_type: 'blind',
      room_name: 'Living Room',
      blinds_type: 'Roller',
      panels: [70, 70],
      height_cm: heightCm,
      material_id: MATERIAL.id,
      material_name: MATERIAL.name,
      material_price_per_sqm: ratePerSqm,
      cassette_id: CASSETTE.id,
      cassette_name: CASSETTE.name,
      cassette_price_per_m: 20,
      cassette_price_basis: 'per_m',
      bottom_rail_id: BOTTOM_RAIL.id,
      bottom_rail_name: BOTTOM_RAIL.name,
      bottom_rail_price_per_m: 0,
      bottom_rail_price_basis: 'per_m',
      control_id: CONTROL.id,
      control_name: CONTROL.name,
      control_price_per_item: 0,
      control_price_basis: 'per_panel',
      installation_id: null,
      installation_name: null,
      installation_price_per_item: null,
      installation_price_basis: null,
      attributes: {},
      quantity: 2,
      unit_price: unit,
      line_total: unit * 2,
      base_unit_price: null,
      addons: [],
      preset_id: null,
    };
    return {
      ...row,
      locked_base_price: unit,
      locked_inputs_fingerprint: pricingFingerprint(lockInputFromRow(row)),
      quoted_base_price: unit,
    };
  }

  /** The typed-price preset, frozen at 25 at every send. */
  function presetRow() {
    const row = {
      id: 'li2',
      uid: UID_B,
      position: 1,
      hidden: false,
      item_type: 'preset',
      preset_id: null,
      title: '',
      description: 'Installation',
      attributes: {},
      quantity: 1,
      unit_price: 25,
      line_total: 25,
      base_unit_price: null,
      addons: [],
    };
    return {
      ...row,
      locked_base_price: 25,
      locked_inputs_fingerprint: pricingFingerprint(lockInputFromRow(row)),
      quoted_base_price: 25,
    };
  }

  /** Rev 1: sent while the fabric was $25/m², the blind at 98. */
  const rev1Rows = () => [blindRow(200, 25), presetRow()];
  /** Rev 2: fabric raised to $30, the blind made taller and re-sent at 120.40. */
  const rev2Rows = () => [blindRow(220, 30), presetRow()];

  /**
   * The order as it stands after Rev 2 went out: `status`, Rev 2's rows,
   * today's catalog at $30/m², and Rev 1 readable from `order_revisions`.
   */
  function seedAfterRev2(status = 'sent') {
    db.responses['orders.select'] = [
      { id: 'o1', status, expiry_date: '2099-01-01', line_items: rev2Rows() },
    ];
    db.responses['materials.select'] = [{ ...MATERIAL, price_per_sqm: 30 }];
    db.responses['order_revisions.select'] = [
      {
        rev_no: 1,
        source: {
          order: { title: null, discount_type: 'percent', discount_value: 10 },
          line_items: rev1Rows(),
        },
      },
    ];
  }

  /** Rev 1's line items as the editor sends them back after a restore. */
  function rev1Payload(edit: Record<string, unknown> = {}) {
    const body = payload() as unknown as Record<string, unknown> & {
      line_items: Record<string, unknown>[];
    };
    body.expiry_date = '2099-01-01';
    body.line_items[0] = { ...body.line_items[0], uid: UID_A, ...edit };
    body.line_items[1] = { ...body.line_items[1], uid: UID_B };
    body.restore_from_revision = REV1_ID;
    return body;
  }

  const put = (body: unknown) =>
    ordersApp.request(
      '/o1',
      { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } },
      ENV
    );

  /** The rows the save inserted, in position order. */
  const savedRows = () =>
    (db.insertPayloads['line_items']?.[0] ?? []) as Record<string, number | string | null>[];

  it('restores Rev 1 prices for untouched items after a catalog price rise', async () => {
    seedAfterRev2();
    const res = await put(rev1Payload());
    expect(res.status).toBe(200);
    const [blind, preset] = savedRows();
    // A plain save would re-price the 200 cm blind at $30: 84 + 28 = 112.
    expect(blind.unit_price).toBe(98);
    expect(blind.material_price_per_sqm).toBe(25);
    expect(blind.locked_base_price).toBe(98);
    expect(preset.unit_price).toBe(25);
    // The customer still holds Rev 2, so the price-update notice keeps
    // measuring against Rev 2's stamp, carried from the CURRENT rows.
    expect(blind.quoted_base_price).toBe(120.4);
    expect(db.filters).toContainEqual(['order_revisions', 'eq', ['id', REV1_ID]]);
    expect(db.filters).toContainEqual(['order_revisions', 'eq', ['order_id', 'o1']]);
  });

  it('keeps the Rev 1 price for an item whose material was archived since', async () => {
    seedAfterRev2();
    db.responses['materials.select'] = [
      { ...MATERIAL, price_per_sqm: 30, active: false, archived_at: '2026-10-20T00:00:00.000Z' },
    ];
    const res = await put(rev1Payload());
    expect(res.status).toBe(200);
    expect(savedRows()[0].unit_price).toBe(98);
    expect(savedRows()[0].material_price_per_sqm).toBe(25);
    // The held lock never consults the catalog, archived or not.
    expect(db.calls).not.toContain('materials.select');
  });

  it('re-prices a restored item that was edited before saving', async () => {
    seedAfterRev2();
    // Loaded Rev 1, then changed the height before pressing Save: that
    // item is re-quoted at today's $30 (1.4 x 2.1 x 30 + 28 = 116.20).
    const res = await put(rev1Payload({ height_cm: 210 }));
    expect(res.status).toBe(200);
    const [blind, preset] = savedRows();
    expect(blind.unit_price).toBe(116.2);
    expect(blind.material_price_per_sqm).toBe(30);
    expect(blind.locked_base_price).toBe(116.2);
    expect(preset.unit_price).toBe(25);
  });

  it('409s restore on awaiting_payment', async () => {
    seedAfterRev2('awaiting_payment');
    const res = await put(rev1Payload());
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Rev 1 can't be restored once the estimate is confirmed."
    );
    expect(db.calls).not.toContain('orders.update');
    expect(db.calls).not.toContain('line_items.delete');
  });

  it('404s a revision of another order', async () => {
    seedAfterRev2();
    // The order filter excludes it, so the read comes back empty.
    db.responses['order_revisions.select'] = [];
    const res = await put(rev1Payload());
    expect(res.status).toBe(404);
    expect(db.filters).toContainEqual(['order_revisions', 'eq', ['order_id', 'o1']]);
    expect(db.calls).not.toContain('orders.update');
    expect(db.calls).not.toContain('line_items.delete');
  });

  it('logs the restore and leaves revisions untouched', async () => {
    seedAfterRev2();
    const res = await put(rev1Payload());
    expect(res.status).toBe(200);
    const logs = db.insertPayloads['order_logs'] as Array<{ message: string }>;
    expect(logs.map((l) => l.message)).toContain('Restored Rev 1 (not sent yet).');
    const revisionWrites = db.calls.filter(
      (call) => call.startsWith('order_revisions.') && call !== 'order_revisions.select'
    );
    expect(revisionWrites).toEqual([]);

    // The detail read afterwards: the order now holds Rev 1's content and
    // the customer still holds Rev 2, so the banner has changes to list.
    const totals = { subtotal: 0, discount_amount: 0, taxable_amount: 0, tax_rate: 13, tax_amount: 0, total: 0 };
    const head = { id: 'o1', status: 'sent', order_date: '2026-07-03', expiry_date: '2099-01-01', payments: [], ...totals };
    db.responses['orders.select'] = [{ ...head, line_items: rev1Rows() }];
    db.responses['order_revisions.select'] = [
      {
        id: 'rev-2',
        rev_no: 2,
        sent_at: '2026-10-25T00:00:00.000Z',
        source_kind: 'email',
        total: 0,
        snapshot: buildPublicQuote({ ...head, line_items: rev2Rows() }),
      },
    ];
    const detail = await ordersApp.request('/o1', {}, ENV);
    const body = (await detail.json()) as { data: { revisions: unknown[]; unsent_changes: string[] } };
    expect(body.data.revisions).toHaveLength(1);
    expect(body.data.unsent_changes.length).toBeGreaterThan(0);
  });

  it('400s restore_from_revision on create, where there is no revision', async () => {
    const res = await ordersApp.request(
      '/',
      {
        method: 'POST',
        body: JSON.stringify({ ...payload(), restore_from_revision: REV1_ID }),
        headers: { 'Content-Type': 'application/json' },
      },
      ENV
    );
    expect(res.status).toBe(400);
    expect(db.calls).not.toContain('orders.insert');
    expect(db.calls).not.toContain('order_revisions.select');
  });

  it('GET revision source requires auth', async () => {
    const worker = (await import('../index')).default;
    const res = await worker.fetch(
      new Request(`http://localhost/api/orders/o1/revisions/${REV1_ID}`),
      ENV as never,
      { waitUntil: () => {}, passThroughOnException: () => {} } as never
    );
    expect(res.status).toBe(401);
  });

  it('GET revision source returns the staff copy, or 404 for another order', async () => {
    seedAfterRev2();
    const ok = await ordersApp.request(`/o1/revisions/${REV1_ID}`, {}, ENV);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { data: { rev_no: number; source: { line_items: unknown[] } } };
    expect(body.data.rev_no).toBe(1);
    expect(body.data.source.line_items).toHaveLength(2);

    db.responses['order_revisions.select'] = [];
    expect((await ordersApp.request(`/o1/revisions/${REV1_ID}`, {}, ENV)).status).toBe(404);
  });
});

describe('incomplete draft items — saving (spec 2026-11-02)', () => {
  const json = { 'Content-Type': 'application/json' };
  const create = (body: unknown) =>
    ordersApp.request('/', { method: 'POST', body: JSON.stringify(body), headers: json }, ENV);
  const put = (id: string, body: unknown) =>
    ordersApp.request(`/${id}`, { method: 'PUT', body: JSON.stringify(body), headers: json }, ENV);
  const future = () => torontoDateISO(14);
  const today = () => torontoDateISO();
  /** payload() with its blind replaced by a bulk-added blank row. */
  function blankPayload(over: Record<string, unknown> = {}) {
    const p = payload() as unknown as { line_items: Record<string, unknown>[]; order_date: string; expiry_date: string };
    p.order_date = today();
    p.expiry_date = future();
    p.line_items[0] = {
      item_type: 'blind', room_name: 'Kitchen', blinds_type: '', panels: [null], height_cm: null,
      material_id: null, cassette_id: null, bottom_rail_id: null, control_id: null, quantity: 1, ...over,
    };
    return p;
  }

  it('creates a draft whose blind has no type, width, height or material', async () => {
    db.orderInsertResults = [{ data: { id: 'n1' } }];
    const res = await create(blankPayload());
    expect(res.status).toBe(201);
    const [row] = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(row).toMatchObject({ blinds_type: '', panels: [null], height_cm: null, material_id: null, material_name: null, material_price_per_sqm: null, line_total: 0, unit_price: 0, base_unit_price: null });
  });

  it('keeps the same column set on an incomplete row as on a priced one', async () => {
    db.orderInsertResults = [{ data: { id: 'n2' } }];
    const p = blankPayload();
    p.line_items.push(payload().line_items[0] as unknown as Record<string, unknown>);
    await create(p);
    const rows = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    const keys = rows.map((r) => Object.keys(r).sort().join(','));
    expect(new Set(keys).size).toBe(1);
  });

  it('keeps an override and add-ons typed on an incomplete item, charging nothing', async () => {
    db.orderInsertResults = [{ data: { id: 'n3' } }];
    const res = await create(blankPayload({ unit_price_override: 150, addons: [{ label: 'Motor', price: 50 }] }));
    expect(res.status).toBe(201);
    const [row] = db.insertPayloads['line_items']?.[0] as Record<string, unknown>[];
    expect(row).toMatchObject({ unit_price: 150, base_unit_price: 0, addons: [{ label: 'Motor', price: 50 }], line_total: 0 });
  });

  it('still rejects a typed garbage measurement', async () => {
    const res = await create(blankPayload({ panels: [-5] }));
    expect(res.status).toBe(400);
    expect(db.calls).not.toContain('orders.insert');
  });

  it('PUT on a draft accepts an incomplete item', async () => {
    db.responses['orders.select'] = [{ id: 'd1', status: 'draft', expiry_date: future(), line_items: [] }];
    const res = await put('d1', blankPayload());
    expect(res.status).toBe(200);
    expect(db.calls).toContain('rpc.save_order_with_items');
  });

  it('PUT on a sent order refuses an incomplete item and writes nothing', async () => {
    db.responses['orders.select'] = [{ id: 's1', status: 'sent', expiry_date: future(), line_items: [] }];
    const p = payload() as unknown as { line_items: Record<string, unknown>[]; order_date: string; expiry_date: string };
    p.order_date = today();
    p.expiry_date = future();
    p.line_items[0].control_id = null;
    const res = await put('s1', p);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'Item 1 (Living Room): choose a control option.' });
    expect(db.calls).not.toContain('line_items.delete');
    expect(db.calls).not.toContain('orders.update');
  });

  it('completing an overridden incomplete item logs no price-change line', async () => {
    db.responses['orders.select'] = [{
      id: 'd2', status: 'draft', expiry_date: future(),
      line_items: [{ position: 0, unit_price: 150, base_unit_price: 0, addons: [] }],
    }];
    const p = payload() as unknown as { line_items: Record<string, unknown>[]; order_date: string; expiry_date: string };
    p.order_date = today();
    p.expiry_date = future();
    p.line_items = [{ ...p.line_items[0], unit_price_override: 150 }];
    const res = await put('d2', p);
    expect(res.status).toBe(200);
    const messages = ((db.insertPayloads['order_logs'] ?? []) as Array<{ message: string }>).map((l) => l.message);
    expect(messages.filter((m) => m.includes('price override'))).toEqual([]);
  });
});

describe('incomplete draft items — leaving draft is gated (spec 2026-11-02)', () => {
  const future = () => torontoDateISO(14);
  /** A Roller row with its scoped control still open. */
  const OPEN_ROW = {
    item_type: 'blind', position: 0, room_name: 'Kitchen', blinds_type: 'Roller', panels: [70], height_cm: 200,
    material_id: MATERIAL.id, cassette_id: CASSETTE.id, bottom_rail_id: BOTTOM_RAIL.id, control_id: null,
    installation_id: null, attributes: {}, quantity: 1, unit_price: 0, line_total: 0, base_unit_price: null,
    material_name: 'Blackout White', cassette_name: 'Standard', bottom_rail_name: 'Regular', control_name: null,
    addons: [], hidden: false, title: '', description: '', note: '', color: '', show_original_price: true,
  };
  const MESSAGE = 'Item 1 (Kitchen): choose a control option.';
  const json = { 'Content-Type': 'application/json' };
  const company = () => [{ company_name: 'Blinds Nisa', logo_url: null, email: 'x@y.z', phone: '', address: '', hst_number: '', terms_and_conditions: 'T&C', default_expiry_days: 14 }];
  /** A full order bundle, as `readDetail` returns it, for /pdf. */
  function bundle(status: string) {
    return {
      id: 'g1', status, order_number: 'F0307-126', order_date: torontoDateISO(), expiry_date: future(),
      subtotal: 0, discount_amount: 0, taxable_amount: 0, tax_amount: 0, total: 0, tax_rate: 0.13,
      public_token: 'tok', terms_snapshot: null, line_items: [OPEN_ROW], payments: [], customer_id: 'c1',
      customer: { first_name: 'A', last_name: 'B', email: 'a@example.com', phone: '', shipping_address_line1: '', shipping_address_line2: '', shipping_city: '', shipping_province: '', shipping_postal_code: '', billing_same_as_shipping: true, billing_address_line1: '', billing_address_line2: '', billing_city: '', billing_province: '', billing_postal_code: '' },
    };
  }
  /**
   * Asserts the transition had no side effect at all: no status or token
   * write, no price freeze or quoted stamp, and no `order_revisions` row
   * (every send and stage stamp cuts one through `stampSent`).
   */
  function expectUntouched() {
    expect(db.calls).not.toContain('orders.update');
    expect(db.calls).not.toContain('line_items.update');
    expect(db.calls).not.toContain('order_revisions.insert');
    expect(db.calls).not.toContain('order_revisions.select');
  }

  it('/pdf refuses a draft with an incomplete item', async () => {
    db.responses['orders.select'] = [bundle('draft')];
    db.responses['company_settings.select'] = company();
    const res = await ordersApp.request('/g1/pdf', { method: 'GET' }, ENV);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: MESSAGE });
  });

  it('/pdf is NOT re-judged once the order has left draft', async () => {
    // A sent order is complete by the invariant; a later Settings change
    // must never block its documents.
    db.responses['orders.select'] = [bundle('sent')];
    db.responses['company_settings.select'] = company();
    const res = await ordersApp.request('/g1/pdf', { method: 'GET' }, ENV);
    expect(res.status).toBe(200);
  });

  it('/mark-sent refuses', async () => {
    db.responses['orders.select'] = [{ id: 'g1', status: 'draft', expiry_date: future() }];
    db.responses['line_items.select'] = [OPEN_ROW];
    const res = await ordersApp.request('/g1/mark-sent', { method: 'POST' }, ENV);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: MESSAGE });
    expectUntouched();
  });

  it('/mark-sent on a COMPLETE draft goes through and cuts a revision', async () => {
    // The positive control for `expectUntouched`: the same route, once the
    // item is complete, writes the status and an `order_revisions` row.
    db.responses['orders.select'] = [{ id: 'g1', status: 'draft', expiry_date: future() }];
    db.responses['line_items.select'] = [{ ...OPEN_ROW, control_id: CONTROL.id }];
    const res = await ordersApp.request('/g1/mark-sent', { method: 'POST' }, ENV);
    expect(res.status).toBe(200);
    expect(db.calls).toContain('orders.update');
    expect(db.calls).toContain('order_revisions.insert');
  });

  it('/confirm refuses a draft', async () => {
    db.responses['orders.select'] = [{ id: 'g1', status: 'draft' }];
    db.responses['line_items.select'] = [OPEN_ROW];
    const res = await ordersApp.request('/g1/confirm', { method: 'POST' }, ENV);
    expect(res.status).toBe(400);
    expectUntouched();
  });

  it.each(['sent', 'installed'])('/status draft → %s refuses', async (to) => {
    db.responses['orders.select'] = [{ id: 'g1', status: 'draft', sent_at: null, confirmed_at: null, installed_at: null }];
    db.responses['line_items.select'] = [OPEN_ROW];
    const res = await ordersApp.request('/g1/status', { method: 'POST', body: JSON.stringify({ to }), headers: json }, ENV);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: MESSAGE });
    expectUntouched();
  });

  it('/status from a non-draft stage is never re-judged', async () => {
    db.responses['orders.select'] = [{ id: 'g1', status: 'in_progress', sent_at: 'x', confirmed_at: 'x', installed_at: null }];
    db.responses['line_items.select'] = [OPEN_ROW];
    const res = await ordersApp.request('/g1/status', { method: 'POST', body: JSON.stringify({ to: 'ready' }), headers: json }, ENV);
    expect(res.status).toBe(200);
  });

  it('/status sent → draft stays allowed', async () => {
    db.responses['orders.select'] = [{ id: 'g1', status: 'sent', sent_at: 'x', confirmed_at: null, installed_at: null }];
    db.responses['line_items.select'] = [OPEN_ROW];
    const res = await ordersApp.request('/g1/status', { method: 'POST', body: JSON.stringify({ to: 'draft' }), headers: json }, ENV);
    expect(res.status).toBe(200);
  });
});

describe('incomplete draft items — reads (spec 2026-11-02)', () => {
  const OPEN_ROW = { order_id: 'd1', item_type: 'blind', position: 0, room_name: 'Kitchen', blinds_type: 'Roller', panels: [70], height_cm: 200, material_id: MATERIAL.id, cassette_id: CASSETTE.id, bottom_rail_id: BOTTOM_RAIL.id, control_id: null, installation_id: null, attributes: {} };

  it('GET / attaches incomplete_items to drafts only', async () => {
    db.responses['orders.select'] = [{ id: 'd1', status: 'draft', payments: [] }, { id: 's1', status: 'sent', payments: [] }];
    db.responses['line_items.select'] = [OPEN_ROW];
    const res = await ordersApp.request('/', { method: 'GET' }, ENV);
    const { data } = (await res.json()) as { data: Array<{ id: string; incomplete_items: number }> };
    expect(data.map((o) => [o.id, o.incomplete_items])).toEqual([['d1', 1], ['s1', 0]]);
  });

  it('GET /grouped attaches incomplete_items', async () => {
    db.responses['orders.select'] = [{ id: 'd1', status: 'draft', customer_id: 'c1', created_at: '2026-11-02T00:00:00Z', customer: { id: 'c1', first_name: 'A', last_name: 'B', email: '', phone: '' }, payments: [] }];
    db.responses['line_items.select'] = [OPEN_ROW];
    const res = await ordersApp.request('/grouped?status=all', { method: 'GET' }, ENV);
    const { data } = (await res.json()) as { data: Array<{ orders: Array<{ incomplete_items: number }> }> };
    expect(data[0].orders[0].incomplete_items).toBe(1);
  });

  it('GET /:id annotates each line with missing_fields', async () => {
    db.responses['orders.select'] = [{ id: 'd1', status: 'draft', expiry_date: '2099-01-01', line_items: [OPEN_ROW], payments: [] }];
    const res = await ordersApp.request('/d1', { method: 'GET' }, ENV);
    const { data } = (await res.json()) as { data: { incomplete_items: number; line_items: Array<{ missing_fields: string[] }> } };
    expect(data.incomplete_items).toBe(1);
    expect(data.line_items[0].missing_fields).toEqual(['control option']);
  });

  it('GET /:id still answers 200, un-annotated, when the scoping read fails', async () => {
    // The annotation is best-effort: it often follows a committed write,
    // and a 500 there would invite a retry that repeats the write.
    // A fresh copy: the annotation mutates its rows, and OPEN_ROW is shared.
    db.responses['orders.select'] = [{ id: 'd1', status: 'draft', expiry_date: '2099-01-01', line_items: [{ ...OPEN_ROW, missing_fields: undefined }], payments: [] }];
    db.opErrors['blind_types.select'] = { message: 'scoping read failed' };
    const res = await ordersApp.request('/d1', { method: 'GET' }, ENV);
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as { data: { id: string; incomplete_items?: number; line_items: Array<{ missing_fields?: string[] }> } };
    expect(data.id).toBe('d1');
    expect(data.incomplete_items).toBeUndefined();
    expect(data.line_items[0].missing_fields).toBeUndefined();
  });
});

describe('PUT /:id — atomic save and version check', () => {
  const json = { 'Content-Type': 'application/json' };
  const draft = { id: 'v1', status: 'draft', expiry_date: '2026-07-17', line_items: [] };

  it('writes the order and its items in ONE database call', async () => {
    db.responses['orders.select'] = [draft];
    const res = await ordersApp.request('/v1', { method: 'PUT', body: JSON.stringify(payload()), headers: json }, ENV);
    expect(res.status).toBe(200);

    const saves = db.rpcCalls.filter((c) => c.name === 'save_order_with_items');
    expect(saves).toHaveLength(1);
    expect(saves[0].args.p_order_id).toBe('v1');
    expect(saves[0].args.p_items as unknown[]).toHaveLength(2);
    expect((saves[0].args.p_fields as Record<string, unknown>).total).toBe(395.61);
    // The three separate writes are gone.
    expect(db.calls).not.toContain('line_items.delete');
    expect(db.calls).not.toContain('line_items.insert');
  });

  it('sends no expected version when the client sent none', async () => {
    db.responses['orders.select'] = [draft];
    await ordersApp.request('/v1', { method: 'PUT', body: JSON.stringify(payload()), headers: json }, ENV);
    expect(db.rpcCalls.at(-1)?.args.p_expected_version).toBeNull();
  });

  it('passes the client version through to the database', async () => {
    db.responses['orders.select'] = [draft];
    await ordersApp.request(
      '/v1',
      { method: 'PUT', body: JSON.stringify({ ...payload(), expected_version: 7 }), headers: json },
      ENV
    );
    expect(db.rpcCalls.at(-1)?.args.p_expected_version).toBe(7);
  });

  it('answers 409 version_conflict when the stored version has moved', async () => {
    db.responses['orders.select'] = [draft];
    db.opErrors['rpc.save_order_with_items'] = { message: 'version_conflict' };
    const res = await ordersApp.request(
      '/v1',
      { method: 'PUT', body: JSON.stringify({ ...payload(), expected_version: 3 }), headers: json },
      ENV
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'version_conflict' });
    // Nothing is logged for a save that did not happen.
    expect(db.calls).not.toContain('order_logs.insert');
  });

  it('answers 500 for any other database failure', async () => {
    db.responses['orders.select'] = [draft];
    db.opErrors['rpc.save_order_with_items'] = { message: 'connection reset' };
    const res = await ordersApp.request('/v1', { method: 'PUT', body: JSON.stringify(payload()), headers: json }, ENV);
    expect(res.status).toBe(500);
  });

  it('refuses an expected_version beyond the Postgres integer range', async () => {
    db.responses['orders.select'] = [draft];
    const res = await ordersApp.request(
      '/v1',
      { method: 'PUT', body: JSON.stringify({ ...payload(), expected_version: 2_147_483_648 }), headers: json },
      ENV
    );
    expect(res.status).toBe(400);
  });

  it('refuses expected_version on create', async () => {
    const res = await ordersApp.request(
      '/',
      { method: 'POST', body: JSON.stringify({ ...payload(), expected_version: 0 }), headers: json },
      ENV
    );
    expect(res.status).toBe(400);
  });
});

describe('POST /:id/unconfirm', () => {
  it('refuses while any payment is recorded, even one below the 50% deposit', async () => {
    db.responses['orders.select'] = [{ id: 'u1', status: 'awaiting_payment' }];
    db.responses['payments.count'] = [1];
    const res = await ordersApp.request('/u1/unconfirm', { method: 'POST' }, ENV);
    expect(res.status).toBe(409);
    expect(db.calls).not.toContain('orders.update');
  });

  it('reverses a confirmation whose ledger is empty', async () => {
    db.responses['orders.select'] = [{ id: 'u1', status: 'awaiting_payment', payments: [] }];
    db.responses['payments.count'] = [0];
    const res = await ordersApp.request('/u1/unconfirm', { method: 'POST' }, ENV);
    expect(res.status).toBe(200);
    expect(db.updatePayloads.orders?.[0]).toMatchObject({ status: 'sent', confirmed_at: null, terms_accepted_at: null, confirmed_ip: null });
    // The status half of the rule is re-applied as a database guard.
    expect(db.filters).toContainEqual(['orders', 'eq', ['status', 'awaiting_payment']]);
  });

  it('still refuses an order that is not awaiting payment', async () => {
    db.responses['orders.select'] = [{ id: 'u1', status: 'in_progress' }];
    const res = await ordersApp.request('/u1/unconfirm', { method: 'POST' }, ENV);
    expect(res.status).toBe(409);
  });
});

describe('POST /:id/payments — duplicates and e-Transfer claims', () => {
  const json = { 'Content-Type': 'application/json' };
  const KEY = '99999999-9999-4999-8999-999999999999';
  const ET = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

  it('answers 200 and records nothing when the same client_key was already recorded', async () => {
    db.responses['orders.select'] = [{ id: 'pay1', status: 'in_progress', total: 500, payments: [{ amount: 100 }] }];
    db.responses['payments.select'] = [{ id: 'p-existing', order_id: 'pay1', amount: 100 }];
    const res = await ordersApp.request(
      '/pay1/payments',
      { method: 'POST', body: JSON.stringify({ amount: 100, client_key: KEY }), headers: json },
      ENV
    );
    expect(res.status).toBe(200);
    expect(db.calls).not.toContain('payments.insert');
    expect(db.filters).toContainEqual(['payments', 'eq', ['client_key', KEY]]);
  });

  it('409s when the e-Transfer is no longer pending, and records nothing', async () => {
    db.responses['orders.select'] = [{ id: 'pay1', status: 'in_progress', total: 500, payments: [] }];
    db.responses['etransfers.update'] = []; // the guarded claim matched no row
    const res = await ordersApp.request(
      '/pay1/payments',
      { method: 'POST', body: JSON.stringify({ amount: 100, etransfer_id: ET }), headers: json },
      ENV
    );
    expect(res.status).toBe(409);
    expect(db.calls).not.toContain('payments.insert');
    expect(db.filters).toContainEqual(['etransfers', 'eq', ['status', 'pending']]);
  });

  it('claims the e-Transfer BEFORE recording the payment', async () => {
    db.responses['orders.select'] = [{ id: 'pay1', status: 'in_progress', total: 500, payments: [] }];
    db.responses['etransfers.update'] = [{ id: ET }];
    db.responses['payments.insert'] = [{ id: 'p-new' }];
    const res = await ordersApp.request(
      '/pay1/payments',
      { method: 'POST', body: JSON.stringify({ amount: 100, etransfer_id: ET }), headers: json },
      ENV
    );
    expect(res.status).toBe(201);
    expect(db.calls.indexOf('etransfers.update')).toBeLessThan(db.calls.indexOf('payments.insert'));
    expect(db.updatePayloads.etransfers?.[0]).toEqual({ status: 'applied', order_id: 'pay1' });
    expect(db.updatePayloads.etransfers?.at(-1)).toEqual({ payment_id: 'p-new' });
  });

  it('releases the claim when the payment cannot be recorded', async () => {
    db.responses['orders.select'] = [{ id: 'pay1', status: 'in_progress', total: 500, payments: [] }];
    db.responses['etransfers.update'] = [{ id: ET }];
    db.opErrors['payments.insert'] = { message: 'write failed' };
    const res = await ordersApp.request(
      '/pay1/payments',
      { method: 'POST', body: JSON.stringify({ amount: 100, etransfer_id: ET }), headers: json },
      ENV
    );
    expect(res.status).toBe(500);
    expect(db.updatePayloads.etransfers?.at(-1)).toEqual({ status: 'pending', order_id: null });
  });

  it('409s when the key belongs to a different payment, and records nothing', async () => {
    db.responses['orders.select'] = [{ id: 'pay1', status: 'in_progress', total: 500, payments: [] }];
    db.responses['payments.select'] = [{ id: 'p-existing', order_id: 'pay1', amount: 250 }];
    const res = await ordersApp.request(
      '/pay1/payments',
      { method: 'POST', body: JSON.stringify({ amount: 100, client_key: KEY }), headers: json },
      ENV
    );
    expect(res.status).toBe(409);
    expect(db.calls).not.toContain('payments.insert');
  });

  it('releases this request\'s own claim on a duplicate insert and never answers 200 blind', async () => {
    db.responses['orders.select'] = [{ id: 'pay1', status: 'in_progress', total: 500, payments: [] }];
    db.responses['etransfers.update'] = [{ id: ET }];
    db.opErrors['payments.insert'] = { code: '23505', message: 'duplicate key value' };
    const res = await ordersApp.request(
      '/pay1/payments',
      { method: 'POST', body: JSON.stringify({ amount: 100, etransfer_id: ET, client_key: KEY }), headers: json },
      ENV
    );
    expect(res.status).toBe(500);
    expect(db.updatePayloads.etransfers?.at(-1)).toEqual({ status: 'pending', order_id: null });
  });

  it('skips the claim for a replay that carries an etransfer_id', async () => {
    db.responses['orders.select'] = [{ id: 'pay1', status: 'in_progress', total: 500, payments: [] }];
    db.responses['payments.select'] = [{ id: 'p-existing', order_id: 'pay1', amount: 100 }];
    db.responses['etransfers.select'] = [{ id: ET, payment_id: 'p-existing' }];
    const res = await ordersApp.request(
      '/pay1/payments',
      { method: 'POST', body: JSON.stringify({ amount: 100, etransfer_id: ET, client_key: KEY }), headers: json },
      ENV
    );
    expect(res.status).toBe(200);
    expect(db.calls).not.toContain('etransfers.update');
    expect(db.calls).not.toContain('payments.insert');
  });

  it('scopes the release to this request\'s own claim', async () => {
    db.responses['orders.select'] = [{ id: 'pay1', status: 'in_progress', total: 500, payments: [] }];
    db.responses['etransfers.update'] = [{ id: ET }];
    db.opErrors['payments.insert'] = { message: 'write failed' };
    await ordersApp.request(
      '/pay1/payments',
      { method: 'POST', body: JSON.stringify({ amount: 100, etransfer_id: ET }), headers: json },
      ENV
    );
    const f = db.filters.filter(([t]) => t === 'etransfers');
    expect(f).toContainEqual(['etransfers', 'eq', ['status', 'applied']]);
    expect(f).toContainEqual(['etransfers', 'eq', ['order_id', 'pay1']]);
    expect(f).toContainEqual(['etransfers', 'is', ['payment_id', null]]);
  });
});

describe('DELETE /:id/payments/:paymentId — linked e-Transfer', () => {
  beforeEach(() => {
    db.responses['payments.select'] = [{ id: 'p1', order_id: 'o1', amount: 250 }];
    db.responses['orders.select'] = [{ id: 'o1', status: 'ready', payments: [] }];
  });
  const del = () => ordersApp.request('/o1/payments/p1', { method: 'DELETE' }, ENV);

  it('releases the e-Transfer behind the payment before the payment row goes', async () => {
    db.responses['etransfers.select'] = [{ id: 'et1' }];
    const res = await del();
    expect(res.status).toBe(200);
    expect(db.updatePayloads.etransfers?.[0]).toEqual({ status: 'pending', order_id: null, payment_id: null });
    expect(db.filters).toContainEqual(['etransfers', 'eq', ['payment_id', 'p1']]);
    expect(db.filters).toContainEqual(['etransfers', 'in', ['id', ['et1']]]);
    expect(db.filters).toContainEqual(['etransfers', 'eq', ['status', 'applied']]);
    // BEFORE the delete: the foreign key nulls payment_id the moment the
    // payment row goes, and the transfer could no longer be found by it.
    expect(db.calls.indexOf('etransfers.update')).toBeLessThan(db.calls.indexOf('payments.delete'));
  });

  it('answers 500 and keeps the payment when the release fails', async () => {
    db.responses['etransfers.select'] = [{ id: 'et1' }];
    db.opErrors['etransfers.update'] = { message: 'release failed' };
    const res = await del();
    expect(res.status).toBe(500);
    expect(db.calls).not.toContain('payments.delete');
  });

  it('answers 500 and keeps the payment when the lookup fails', async () => {
    db.opErrors['etransfers.select'] = { message: 'lookup failed' };
    const res = await del();
    expect(res.status).toBe(500);
    expect(db.calls).not.toContain('payments.delete');
  });

  it('re-applies the released e-Transfer when the payment delete fails', async () => {
    db.responses['etransfers.select'] = [{ id: 'et1' }];
    db.responses['etransfers.update'] = [{ id: 'et1' }]; // rows the release (and the restore) updated
    db.opErrors['payments.delete'] = { message: 'delete failed' };
    const res = await del();
    expect(res.status).toBe(500);
    expect(db.updatePayloads.etransfers).toEqual([
      { status: 'pending', order_id: null, payment_id: null },
      { status: 'applied', order_id: 'o1', payment_id: 'p1' },
    ]);
    expect(db.filters.filter(([t, m, a]) => t === 'etransfers' && m === 'in' && (a[0] as string) === 'id')).toHaveLength(2);
  });

  it('logs when the restore itself fails', async () => {
    db.responses['etransfers.select'] = [{ id: 'et1' }];
    db.responses['etransfers.update'] = [{ id: 'et1' }]; // rows the release updated
    db.opErrors['payments.delete'] = { message: 'delete failed' };
    let n = 0;
    Object.defineProperty(db.opErrors, 'etransfers.update', {
      enumerable: true,
      get: () => (++n > 1 ? { message: 'restore failed' } : undefined),
    });
    const res = await del();
    expect(res.status).toBe(500);
    expect(db.calls).toContain('order_logs.insert');
    expect(JSON.stringify(db.insertPayloads.order_logs)).toContain('could not be restored');
  });

  it('deletes cleanly when no e-Transfer is linked', async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(db.calls).not.toContain('etransfers.update');
    expect(db.calls).toContain('payments.delete');
  });
});

describe('POST /:id/payments — possible duplicate of an e-Transfer payment', () => {
  const json = { 'Content-Type': 'application/json' };
  const ET = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  // A payment on the order that came from an e-Transfer (an etransfers row links to it).
  const VIA_ET = { id: 'p-et', order_id: 'pay1', amount: 250, paid_on: '2026-11-20', etransfers: [{ id: ET }] };
  // No client_key in these bodies: this fake answers every `payments`
  // select with the same rows, so a key lookup would "find" VIA_ET and
  // take the replay path. The key-first ordering is pinned in
  // `lib/etransferClaim.test.ts`. The fake also ignores the SQL date
  // range, so the date cases below exercise the helper's own re-check.
  const post = (body: unknown) =>
    ordersApp.request('/pay1/payments', { method: 'POST', body: JSON.stringify(body), headers: json }, ENV);

  beforeEach(() => {
    db.responses['orders.select'] = [{ id: 'pay1', status: 'in_progress', total: 1000, payments: [] }];
  });

  it('409s with code possible_duplicate, names the earlier payment, and records nothing (same day)', async () => {
    db.responses['payments.select'] = [VIA_ET];
    const res = await post({ amount: 250, paid_on: '2026-11-20' });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe('possible_duplicate');
    expect(body.error).toContain('$250.00 dated November 20, 2026');
    expect(db.calls).not.toContain('payments.insert');
    expect(db.filters).toContainEqual(['payments', 'eq', ['order_id', 'pay1']]);
    expect(db.filters).toContainEqual(['payments', 'eq', ['amount', '250.00']]);
    expect(db.filters).toContainEqual(['payments', 'gte', ['paid_on', '2026-11-17']]);
  });

  it('409s when the e-Transfer payment is dated exactly 3 days from the entered date', async () => {
    db.responses['payments.select'] = [VIA_ET];
    const res = await post({ amount: 250, paid_on: '2026-11-23' });
    expect(res.status).toBe(409);
    expect(db.calls).not.toContain('payments.insert');
  });

  it('records a same-amount payment dated 4 or more days away without asking (deposit, then balance)', async () => {
    db.responses['payments.select'] = [VIA_ET];
    db.responses['payments.insert'] = [{ id: 'p-new' }];
    expect((await post({ amount: 250, paid_on: '2026-11-24' })).status).toBe(201);
    expect((await post({ amount: 250, paid_on: '2026-12-18' })).status).toBe(201);
  });

  it('records it, and says so on the order, when the request confirms the duplicate', async () => {
    db.responses['payments.select'] = [VIA_ET];
    db.responses['payments.insert'] = [{ id: 'p-new' }];
    const res = await post({ amount: 250, paid_on: '2026-11-20', confirm_duplicate: true });
    expect(res.status).toBe(201);
    expect(db.calls).toContain('payments.insert');
    expect(db.filters.some(([t, m]) => t === 'payments' && m === 'gte')).toBe(false);
    const logs = (db.insertPayloads.order_logs ?? []) as Array<{ message: string }>;
    expect(logs.some((l) => l.message === 'Payment of $250.00 recorded as a separate payment, confirmed by staff after a possible-duplicate warning.')).toBe(true);
  });

  it('records an amount that matches only a hand-entered payment', async () => {
    db.responses['payments.select'] = [{ ...VIA_ET, etransfers: [] }];
    db.responses['payments.insert'] = [{ id: 'p-new' }];
    expect((await post({ amount: 250, paid_on: '2026-11-20' })).status).toBe(201);
  });

  it('answers 500 and records nothing when the check cannot run', async () => {
    db.opErrors['payments.select'] = { message: 'read failed' };
    const res = await post({ amount: 250 });
    expect(res.status).toBe(500);
    expect(db.calls).not.toContain('payments.insert');
  });

  it('409s possible_duplicate when applying an e-Transfer that matches a hand-entered payment, taking no claim', async () => {
    db.responses['payments.select'] = [{ ...VIA_ET, etransfers: [] }];
    const res = await post({ amount: 250, paid_on: '2026-11-20', etransfer_id: ET });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; error: string };
    expect(body.code).toBe('possible_duplicate');
    expect(body.error).toContain('A payment of $250.00 dated November 20, 2026 was entered by hand');
    expect(db.calls).not.toContain('etransfers.update');
    expect(db.calls).not.toContain('payments.insert');
  });

  it('accepts confirm_duplicate with etransfer_id: claims, records and logs it', async () => {
    db.responses['payments.select'] = [{ ...VIA_ET, etransfers: [] }];
    db.responses['etransfers.update'] = [{ id: ET }];
    db.responses['payments.insert'] = [{ id: 'p-new' }];
    const res = await post({ amount: 250, paid_on: '2026-11-20', etransfer_id: ET, confirm_duplicate: true });
    expect(res.status).toBe(201);
    expect(db.calls).toContain('etransfers.update');
    expect(db.calls).toContain('payments.insert');
  });
});

describe('request body limits (Worker entry)', () => {
  it('rejects an oversized public body with 413', async () => {
    const worker = (await import('../index')).default;
    const res = await worker.fetch(
      new Request('http://localhost/intake/lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.9.9' },
        body: JSON.stringify({ message: 'x'.repeat(40 * 1024) }),
      }),
      ENV as never,
      { waitUntil: () => {}, passThroughOnException: () => {} } as never
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Request too large' });
  });

  it('lets a normal-sized public body through to the route', async () => {
    const worker = (await import('../index')).default;
    const res = await worker.fetch(
      new Request('http://localhost/intake/lead', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '10.9.9.10' },
        body: JSON.stringify({ first_name: 'x' }),
      }),
      ENV as never,
      { waitUntil: () => {}, passThroughOnException: () => {} } as never
    );
    // The route's own validation answers, not the limiter.
    expect(res.status).toBe(400);
  });
});

describe('GET /preview/:token — staff preview of the customer page', () => {
  const TOKEN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const draftRow = {
    id: 'd1',
    status: 'draft',
    order_number: 'T1114-126',
    public_token: TOKEN,
    title: null,
    order_date: '2026-11-14',
    expiry_date: '2099-01-01',
    subtotal: 100,
    discount_amount: 0,
    taxable_amount: 100,
    tax_rate: 13,
    tax_amount: 13,
    total: 113,
    terms_snapshot: '',
    confirmed_at: null,
    line_items: [],
    payments: [],
    order_edit_requests: [],
    customer: { first_name: 'Ann', last_name: 'Lee' },
  };

  it('serves a draft, built like the public payload', async () => {
    db.responses['orders.select'] = [draftRow];
    const res = await ordersApp.request(`/preview/${TOKEN}`, { method: 'GET' }, ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data.status).toBe('draft');
    expect(body.data.total).toBe(113);
    expect(body.data.deposit_due).toBe(56.5);
    // Same sanitisation as the public route.
    expect(body.data).not.toHaveProperty('id');
    expect(body.data).not.toHaveProperty('public_token');
    expect(db.filters).toContainEqual(['orders', 'eq', ['public_token', TOKEN]]);
  });

  it('404s on a malformed token without touching the database', async () => {
    const res = await ordersApp.request('/preview/not-a-uuid', { method: 'GET' }, ENV);
    expect(res.status).toBe(404);
    expect(db.calls).toHaveLength(0);
  });

  it('is not swallowed by GET /:id', async () => {
    db.responses['orders.select'] = [];
    const res = await ordersApp.request(`/preview/${TOKEN}`, { method: 'GET' }, ENV);
    expect(await res.json()).toEqual({ error: 'Estimate not found' });
  });
  it('requires a staff session: a token alone does not open a draft', async () => {
    db.responses['orders.select'] = [draftRow];
    const worker = (await import('../index')).default;
    const res = await worker.fetch(
      new Request(`http://localhost/api/orders/preview/${TOKEN}`),
      ENV as never,
      { waitUntil: () => {}, passThroughOnException: () => {} } as never
    );
    expect(res.status).toBe(401);
    expect(db.calls).not.toContain('orders.select');
  });
});

describe('PUT /:id — customer change retires the public link', () => {
  const json = { 'Content-Type': 'application/json' };
  const OLD_TOKEN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const OTHER_CUSTOMER = '12121212-1212-4121-8121-121212121212';
  const base = { id: 'c1', status: 'draft', expiry_date: '2026-07-17', line_items: [], public_token: OLD_TOKEN };

  it('mints a new token when the order moves to another customer', async () => {
    db.responses['orders.select'] = [{ ...base, customer_id: OTHER_CUSTOMER }];
    const res = await ordersApp.request('/c1', { method: 'PUT', body: JSON.stringify(payload()), headers: json }, ENV);
    expect(res.status).toBe(200);
    const fields = db.rpcCalls.at(-1)?.args.p_fields as Record<string, unknown>;
    expect(fields.public_token).toMatch(/^[0-9a-f-]{36}$/);
    expect(fields.public_token).not.toBe(OLD_TOKEN);
    const logged = (db.insertPayloads.order_logs ?? []) as Array<{ message: string }>;
    expect(logged.some((l) => l.message.includes('previous customer link was retired'))).toBe(true);
  });

  it('keeps the token when the customer is unchanged', async () => {
    db.responses['orders.select'] = [{ ...base, customer_id: payload().customer_id }];
    await ordersApp.request('/c1', { method: 'PUT', body: JSON.stringify(payload()), headers: json }, ENV);
    const fields = db.rpcCalls.at(-1)?.args.p_fields as Record<string, unknown>;
    expect(fields).not.toHaveProperty('public_token');
  });

  it('mints nothing for an order that never had a link', async () => {
    db.responses['orders.select'] = [{ ...base, public_token: null, customer_id: OTHER_CUSTOMER }];
    await ordersApp.request('/c1', { method: 'PUT', body: JSON.stringify(payload()), headers: json }, ENV);
    const fields = db.rpcCalls.at(-1)?.args.p_fields as Record<string, unknown>;
    expect(fields).not.toHaveProperty('public_token');
  });
});

describe('GET /api/orders?q= — customer lookup by words', () => {
  it('finds customers by every word, then orders by those customers', async () => {
    db.responses['customers.select'] = [{ id: 'cust-1' }];
    db.responses['orders.select'] = [];
    const res = await ordersApp.request('/?q=John%20Smith', { method: 'GET' }, ENV);
    expect(res.status).toBe(200);
    const customerOrs = db.filters.filter(([table, method]) => table === 'customers' && method === 'or');
    expect(customerOrs).toHaveLength(2);
    const orderOrs = db.filters.filter(([table, method]) => table === 'orders' && method === 'or');
    expect(String(orderOrs[0][2][0])).toBe('order_number.ilike.%John Smith%,customer_id.in.(cust-1)');
  });
});
