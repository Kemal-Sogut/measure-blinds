// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * A small in-memory stand-in for the supabase-js client, for tests that
 * walk an order through SEVERAL requests and then look at what is left.
 *
 * The scripted fakes in the route suites answer each call with a canned
 * row, which is right for pinning one request but cannot show state that
 * survives from one request into the next. This one keeps rows, applies
 * filters to reads and writes alike, and joins the embeds the order
 * routes read (`line_items`, `payments`, `customer`, `order_edit_requests`).
 *
 * Test support only: nothing in the Worker imports it.
 */

/** One stored row. */
export type Row = Record<string, any>;

/** A failure to return for `table.op` instead of running it. */
export interface DbFailure {
  code?: string;
  message: string;
}

/** The fake client plus the state behind it. */
export interface MemoryDb {
  tables: Record<string, Row[]>;
  /** Keyed `table.op`, e.g. `orders.update`. */
  failures: Record<string, DbFailure>;
  from: (table: string) => any;
  rpc: (name: string, args: Row) => Promise<{ data: unknown; error: DbFailure | null }>;
}

let nextId = 0;

/** Turns a PostgREST `ilike` pattern into a case-insensitive test. */
function ilike(value: unknown, pattern: string): boolean {
  const source = pattern
    .split('%')
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`, 'i').test(String(value ?? ''));
}

/** Creates an empty database; seed it through `tables`. */
export function createMemoryDb(tables: Record<string, Row[]> = {}): MemoryDb {
  const db: MemoryDb = { tables, failures: {}, from, rpc };
  const rowsOf = (table: string): Row[] => (db.tables[table] ??= []);

  /** Attaches the embeds the order routes select; seeded embeds win. */
  function embed(table: string, row: Row): Row {
    const copy = structuredClone(row);
    if (table !== 'orders') return copy;
    const own = (name: string) => structuredClone(rowsOf(name).filter((r) => r.order_id === row.id));
    copy.line_items ??= own('line_items');
    copy.payments ??= own('payments');
    copy.order_edit_requests ??= own('order_edit_requests');
    copy.customer ??= structuredClone(rowsOf('customers').find((c) => c.id === row.customer_id) ?? null);
    return copy;
  }

  function from(table: string): any {
    let op = 'select';
    let payload: any = null;
    let counting = false;
    let max = Infinity;
    const guards: Array<(r: Row) => boolean> = [];

    const run = (): { data: any; error: DbFailure | null; count: number | null } => {
      const failure = db.failures[`${table}.${op}`];
      if (failure) return { data: null, error: failure, count: null };
      if (op === 'insert') {
        const incoming: Row[] = (Array.isArray(payload) ? payload : [payload]).map((r: Row) => ({
          id: `${table}-${++nextId}`,
          ...structuredClone(r),
        }));
        const clash =
          table === 'orders' &&
          incoming.some((r) => rowsOf(table).some((o) => o.order_number === r.order_number));
        if (clash) return { data: null, error: { code: '23505', message: 'duplicate key value' }, count: null };
        rowsOf(table).push(...incoming);
        return { data: incoming.map((r) => embed(table, r)), error: null, count: null };
      }
      const hits = rowsOf(table).filter((r) => guards.every((g) => g(r)));
      if (op === 'update') for (const r of hits) Object.assign(r, structuredClone(payload));
      if (op === 'delete') db.tables[table] = rowsOf(table).filter((r) => !hits.includes(r));
      return {
        data: hits.slice(0, max).map((r) => embed(table, r)),
        error: null,
        count: counting ? hits.length : null,
      };
    };

    const q: any = {};
    const guard = (g: (r: Row) => boolean) => (guards.push(g), q);
    q.select = (_cols?: string, opts?: { count?: string }) => ((counting ||= Boolean(opts?.count)), q);
    q.insert = (p: unknown) => ((op = 'insert'), (payload = p), q);
    q.update = (p: unknown) => ((op = 'update'), (payload = p), q);
    q.delete = () => ((op = 'delete'), q);
    q.eq = (c: string, v: unknown) => guard((r) => r[c] === v);
    q.neq = (c: string, v: unknown) => guard((r) => r[c] !== v);
    q.in = (c: string, v: unknown[]) => guard((r) => v.includes(r[c]));
    q.is = (c: string, v: unknown) => guard((r) => (r[c] ?? null) === v);
    q.not = (c: string, _op: string, v: unknown) => guard((r) => (r[c] ?? null) !== v);
    q.lt = (c: string, v: any) => guard((r) => r[c] < v);
    q.lte = (c: string, v: any) => guard((r) => r[c] <= v);
    q.gt = (c: string, v: any) => guard((r) => r[c] > v);
    q.gte = (c: string, v: any) => guard((r) => r[c] >= v);
    q.ilike = (c: string, p: string) => guard((r) => ilike(r[c], p));
    q.or = (filter: string) =>
      guard((r) =>
        filter.split(',').some((part) => {
          const [col, kind, ...rest] = part.split('.');
          if (kind !== 'ilike') throw new Error(`memoryDb: unsupported or() filter "${part}"`);
          return ilike(r[col], rest.join('.'));
        })
      );
    q.order = () => q;
    q.limit = (n: number) => ((max = n), q);
    q.single = q.maybeSingle = async () => {
      const r = run();
      return { ...r, data: r.data?.[0] ?? null };
    };
    q.then = (ok: any, fail: any) => Promise.resolve(run()).then(ok, fail);
    return q;
  }

  /** Mirrors `save_order_with_items`: patch the order, replace its items. */
  async function rpc(name: string, args: Row) {
    const failure = db.failures[`rpc.${name}`];
    if (failure) return { data: null, error: failure };
    if (name === 'save_order_with_items') {
      const id = args.p_order_id ?? args.p_id;
      const order = rowsOf('orders').find((o) => o.id === id);
      if (!order) throw new Error('memoryDb: save_order_with_items found no order');
      Object.assign(order, structuredClone(args.p_fields));
      db.tables.line_items = [
        ...rowsOf('line_items').filter((l) => l.order_id !== id),
        ...(args.p_items ?? []).map((l: Row) => ({ id: `line_items-${++nextId}`, ...l, order_id: id })),
      ];
    }
    return { data: 1, error: null };
  }

  return db;
}
