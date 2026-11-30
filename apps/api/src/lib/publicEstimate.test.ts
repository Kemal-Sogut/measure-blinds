// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Unit tests for the pure helpers behind the customer estimate payload.
 * The database-backed builder is exercised through the route tests.
 */

import { describe, it, expect } from 'vitest';
import { depositDue, publicEditRequests, publicPayments, sumPayments, PUBLIC_TOKEN_RE } from './publicEstimate';

describe('public estimate helpers', () => {
  it('sums a ledger, tolerating numeric strings and an absent embed', () => {
    expect(sumPayments([{ amount: '10.50' }, { amount: 5 }])).toBe(15.5);
    expect(sumPayments(null)).toBe(0);
  });

  it('quotes half the total, rounded to the cent', () => {
    expect(depositDue(395.61)).toBe(197.81);
    expect(depositDue('100')).toBe(50);
  });

  it('exposes only amount and date of each payment, oldest first', () => {
    const rows = [
      { amount: '20', paid_on: '2026-11-10', note: 'staff only', id: 'p2' },
      { amount: 10, paid_on: '2026-11-01', note: 'staff only', id: 'p1' },
    ];
    expect(publicPayments(rows)).toEqual([
      { amount: 10, paid_on: '2026-11-01' },
      { amount: 20, paid_on: '2026-11-10' },
    ]);
  });

  it('orders change requests oldest first', () => {
    const rows = [
      { id: 'b', message: 'second', created_at: '2026-11-02T00:00:00Z', resolved_at: null },
      { id: 'a', message: 'first', created_at: '2026-11-01T00:00:00Z', resolved_at: '2026-11-03T00:00:00Z' },
    ];
    expect(publicEditRequests(rows).map((r) => r.id)).toEqual(['a', 'b']);
  });

  it('accepts only UUID-shaped tokens', () => {
    expect(PUBLIC_TOKEN_RE.test('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')).toBe(true);
    expect(PUBLIC_TOKEN_RE.test('not-a-uuid')).toBe(false);
  });
});
