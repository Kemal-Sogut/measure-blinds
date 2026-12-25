// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Tests for the on-device copy of unsaved order edits: it round-trips,
 * expires, never returns a damaged or foreign value, and can be wiped.
 */

import { describe, it, expect } from 'vitest';
import {
  DRAFT_TTL_MS,
  clearAllDrafts,
  clearDraft,
  clearExpiredDrafts,
  loadDraft,
  saveDraft,
  type StoredOrderDraft,
} from './orderDraftStore';
import { nextKey } from './draftKeys';
import { newBlindDraft, type ItemDraft } from './lineItemDrafts';
import { safeKeys } from '../../lib/safeStorage';

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => void map.set(k, v),
  };
}

const NOW = 1_800_000_000_000;
const draft = (over: Partial<StoredOrderDraft> = {}): StoredOrderDraft => ({
  savedAt: NOW,
  baseVersion: 3,
  customer: null,
  orderDate: '2026-11-14',
  expiryDate: '2026-11-28',
  title: 'Option A',
  discountType: 'fixed',
  discountValue: '',
  items: [],
  restoreFrom: null,
  ...over,
});

describe('orderDraftStore', () => {
  it('round-trips a draft for an order', () => {
    const s = memoryStorage();
    expect(saveDraft('order-1', draft(), s)).toBe(true);
    expect(loadDraft('order-1', NOW, s)).toEqual(draft());
  });

  it('keeps a new order and each saved order apart', () => {
    const s = memoryStorage();
    saveDraft(undefined, draft({ title: 'new' }), s);
    saveDraft('order-1', draft({ title: 'one' }), s);
    expect(loadDraft(undefined, NOW, s)?.title).toBe('new');
    expect(loadDraft('order-1', NOW, s)?.title).toBe('one');
    expect(loadDraft('order-2', NOW, s)).toBeNull();
  });

  it('expires a draft after the TTL and removes it', () => {
    const s = memoryStorage();
    saveDraft('order-1', draft(), s);
    expect(loadDraft('order-1', NOW + DRAFT_TTL_MS - 1, s)).not.toBeNull();
    expect(loadDraft('order-1', NOW + DRAFT_TTL_MS, s)).toBeNull();
    expect(s.length).toBe(0);
  });

  it('discards a value that is not a draft', () => {
    const s = memoryStorage();
    s.setItem('orderDraft:v1:order-1', '{not json');
    expect(loadDraft('order-1', NOW, s)).toBeNull();
    s.setItem('orderDraft:v1:order-1', JSON.stringify({ savedAt: NOW, items: 'nope' }));
    expect(loadDraft('order-1', NOW, s)).toBeNull();
    s.setItem('orderDraft:v1:order-1', JSON.stringify({ ...draft(), items: [{ key: 'd1', title: 'no add-on list' }] }));
    expect(loadDraft('order-1', NOW, s)).toBeNull();
    expect(s.length).toBe(0);
  });

  it('re-keys the add-ons of a custom item too', () => {
    const s = memoryStorage();
    const custom = { key: 'd1', item_type: 'custom', title: 'Repair', addons: [{ key: 'd1', label: 'Bracket', price: '5' }] };
    saveDraft('order-1', draft({ items: [custom as unknown as ItemDraft] }), s);
    const [restored] = loadDraft('order-1', NOW, s)!.items;
    expect(restored.addons[0].key).not.toBe('d1');
    expect(restored.addons[0].key).not.toBe(restored.key);
  });

  it('gives restored items and add-ons fresh keys, so they cannot clash with new ones', () => {
    const s = memoryStorage();
    const blind = { ...newBlindDraft('d1', { cassette_id: '', bottom_rail_id: '', control_id: '' }), addons: [{ key: 'd2', label: 'Remote', price: '40' }] };
    saveDraft('order-1', draft({ items: [blind] }), s);
    const [restored] = loadDraft('order-1', NOW, s)!.items;
    // A page that has just loaded mints d1, d2, … again.
    const minted = Array.from({ length: 5 }, () => nextKey());
    const keys = [restored.key, ...(restored as typeof blind).addons.map((a) => a.key)];
    expect(new Set([...keys, ...minted]).size).toBe(7);
    expect((restored as typeof blind).addons[0]).toMatchObject({ label: 'Remote', price: '40' });
  });

  it('sweeps expired and damaged drafts, and leaves live ones and other keys', () => {
    const s = memoryStorage();
    saveDraft('old', draft({ savedAt: NOW - DRAFT_TTL_MS }), s);
    saveDraft(undefined, draft(), s);
    s.setItem('orderDraft:v1:broken', '{');
    s.setItem('sidebar', 'open');
    clearExpiredDrafts(NOW, s);
    expect(safeKeys(s).sort()).toEqual(['orderDraft:v1:new', 'sidebar']);
  });

  it('clears one draft, or all of them and nothing else', () => {
    const s = memoryStorage();
    saveDraft('order-1', draft(), s);
    saveDraft('order-2', draft(), s);
    s.setItem('sidebar', 'open');
    clearDraft('order-1', s);
    expect(loadDraft('order-1', NOW, s)).toBeNull();
    expect(loadDraft('order-2', NOW, s)).not.toBeNull();
    clearAllDrafts(s);
    expect(loadDraft('order-2', NOW, s)).toBeNull();
    expect(s.getItem('sidebar')).toBe('open');
  });
});
