// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for the Orders list state kept in the URL, and its balance line. */

import { describe, it, expect } from 'vitest';
import { orderListViewToSearch, parseOrderListView, type OrderListView } from './orderListView';
import { orderBalanceLabel } from './orderBalance';

const parse = (search: string) => parseOrderListView(new URLSearchParams(search));

describe('order list view', () => {
  it('round-trips a filtered view', () => {
    const view: OrderListView = { tab: 'ready', term: 'Ada Kaya', page: 3 };
    expect(parseOrderListView(new URLSearchParams(orderListViewToSearch(view)))).toEqual(view);
  });

  it('leaves the default view out of the URL', () => {
    expect(orderListViewToSearch({ tab: 'confirmed', term: ' ', page: 1 })).toEqual({});
    expect(parse('')).toEqual({ tab: 'confirmed', term: '', page: 1 });
  });

  it('falls back on nonsense', () => {
    expect(parse('tab=nope&page=-2')).toEqual({ tab: 'confirmed', term: '', page: 1 });
    expect(parse('page=1.5').page).toBe(1);
  });
});

describe('orderBalanceLabel', () => {
  it('says what is owed, or that nothing is', () => {
    expect(orderBalanceLabel({ total: 1000, amount_paid: 400 })).toBe('Balance $600.00');
    expect(orderBalanceLabel({ total: 100.3, amount_paid: 100.3 })).toBe('Paid');
    expect(orderBalanceLabel({ total: 100, amount_paid: 120 })).toBe('Paid');
  });

  it('says nothing when the server did not send what was paid', () => {
    expect(orderBalanceLabel({ total: 100 })).toBeNull();
  });
});
