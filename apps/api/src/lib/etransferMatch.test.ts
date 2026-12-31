// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Tests for `resolveOrder`, which decides whether an incoming e-Transfer is
 * credited to an order automatically or parked for a person to assign.
 */

import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createMemoryDb, type Row } from '../testing/memoryDb';
import { extractOrderNumber, resolveOrder } from './etransferMatch';

/** A $1,000 open order for customer `c`. */
const order = (id: string, c: string, over: Row = {}): Row => ({
  id, customer_id: c, status: 'awaiting_payment', order_number: `T0408-${id}26`, total: 1000, payments: [], ...over,
});
const ADA: Row = { id: 'c1', first_name: 'Ada', last_name: 'Kaya', deleted_at: null };

/** Runs the matcher over the given rows and returns the matched order id. */
async function match(orders: Row[], customers: Row[], amount: number, sender: string, reference = '') {
  const db = createMemoryDb({ orders, customers });
  return (await resolveOrder(db as unknown as SupabaseClient, amount, sender, reference))?.id ?? null;
}

describe('resolveOrder', () => {
  it('trusts an order number in the message, whatever the amount or sender', async () => {
    expect(await match([order('1', 'c1')], [ADA], 20, 'Somebody Else', 'for t0408-126 thanks')).toBe('1');
  });

  it('does not credit an order that is not open for payment', async () => {
    expect(await match([order('1', 'c1', { status: 'sent' })], [ADA], 500, 'Ada Kaya', 'T0408-126')).toBeNull();
  });

  it('matches a full name with the 50% deposit or the outstanding balance', async () => {
    expect(await match([order('1', 'c1')], [ADA], 500, 'ADA KAYA')).toBe('1');
    expect(await match([order('1', 'c1', { payments: [{ amount: 300 }] })], [ADA], 700, 'Ada Kaya')).toBe('1');
  });

  it('parks a wrong amount, an unknown sender, and a paid-up order', async () => {
    expect(await match([order('1', 'c1')], [ADA], 499, 'Ada Kaya')).toBeNull();
    expect(await match([order('1', 'c1')], [ADA], 500, 'Zed Quill')).toBeNull();
    expect(await match([order('1', 'c1', { payments: [{ amount: 1000 }] })], [ADA], 500, 'Ada Kaya')).toBeNull();
  });

  it('parks the transfer when two orders fit', async () => {
    expect(await match([order('1', 'c1'), order('2', 'c1')], [ADA], 500, 'Ada Kaya')).toBeNull();
  });

  it('parks a transfer that shares only one name with the customer', async () => {
    expect(await match([order('1', 'c1')], [ADA], 500, 'Ada Lovelace')).toBeNull();
    expect(await match([order('1', 'c1')], [ADA], 500, 'Ada')).toBeNull();
    expect(await match([order('1', 'c1')], [{ ...ADA, last_name: '' }], 500, 'Ada Kaya')).toBeNull();
  });

  it('accepts the two names in either order and with a middle name', async () => {
    expect(await match([order('1', 'c1')], [ADA], 500, 'KAYA ADA')).toBe('1');
    expect(await match([order('1', 'c1')], [ADA], 500, 'Ada Maria Kaya')).toBe('1');
  });
});

describe('extractOrderNumber', () => {
  it('reads the number out of free text', () => {
    expect(extractOrderNumber('deposit t0408-126')).toBe('T0408-126');
    expect(extractOrderNumber('blinds deposit')).toBeNull();
  });

  it('reads a number typed without its hyphen, or with a space', () => {
    expect([extractOrderNumber('T0408126'), extractOrderNumber('T0408 126')]).toEqual(['T0408-126', 'T0408-126']);
  });

  it('does not read a bank reference or a longer code as an order number', () => {
    expect(extractOrderNumber('ref C1204567')).toBeNull();
    expect(extractOrderNumber('CAT0408126X')).toBeNull();
    expect(extractOrderNumber('T040812634')).toBeNull();
  });
});
