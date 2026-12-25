// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Tests for the storage wrappers: they behave like `localStorage` when it
 * works and degrade to "nothing stored" when it throws or is missing.
 */

import { describe, it, expect } from 'vitest';
import { safeGet, safeRemove, safeSet, safeKeys } from './safeStorage';

/** A working in-memory `Storage`. */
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

/** A `Storage` whose every method throws, as a browser with storage blocked does. */
function blockedStorage(): Storage {
  const refuse = () => {
    throw new DOMException('The operation is insecure.', 'SecurityError');
  };
  return { length: 0, clear: refuse, getItem: refuse, key: refuse, removeItem: refuse, setItem: refuse };
}

describe('safeStorage', () => {
  it('round-trips a value through working storage', () => {
    const s = memoryStorage();
    expect(safeSet('k', 'v', s)).toBe(true);
    expect(safeGet('k', s)).toBe('v');
    safeRemove('k', s);
    expect(safeGet('k', s)).toBeNull();
  });

  it('returns null / false instead of throwing when storage is blocked', () => {
    const s = blockedStorage();
    expect(safeGet('k', s)).toBeNull();
    expect(safeSet('k', 'v', s)).toBe(false);
    expect(() => safeRemove('k', s)).not.toThrow();
  });

  it('copes with no storage at all', () => {
    expect(safeGet('k', null)).toBeNull();
    expect(safeSet('k', 'v', null)).toBe(false);
    expect(() => safeRemove('k', null)).not.toThrow();
  });
});

describe('safeKeys', () => {
  it('lists the stored keys', () => {
    const s = memoryStorage();
    safeSet('a', '1', s);
    safeSet('b', '2', s);
    expect(safeKeys(s).sort()).toEqual(['a', 'b']);
  });

  it('returns nothing when storage is blocked or missing', () => {
    // `length` is a plain 0 on the blocked fake, so force the getter to throw too.
    const blocked = { ...blockedStorage(), get length(): number { throw new Error('blocked'); } } as Storage;
    expect(safeKeys(blocked)).toEqual([]);
    expect(safeKeys(null)).toEqual([]);
  });
});
