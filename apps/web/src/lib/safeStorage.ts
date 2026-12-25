// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * `localStorage` that cannot throw.
 *
 * Reading the `localStorage` property itself throws a `SecurityError`
 * when the browser blocks site data (a strict privacy setting, some
 * in-app browsers that open email links), and `setItem` throws when the
 * quota is exhausted. An uncaught throw inside a React effect unmounts
 * the whole tree — on the customer's estimate page that meant a blank
 * screen. Storage is only ever a convenience in this app, so every
 * failure here means "nothing stored", never an error.
 *
 * Each function takes the storage as an optional last argument so tests
 * can pass a fake; callers omit it.
 */

/** The browser's `localStorage`, or null when it is unavailable or blocked. */
function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Reads a value.
 * @returns The stored string, or null when absent or unreadable.
 */
export function safeGet(key: string, storage: Storage | null = browserStorage()): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

/**
 * Writes a value.
 * @returns True when it was stored; false when storage is unavailable or full.
 */
export function safeSet(key: string, value: string, storage: Storage | null = browserStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** Removes a value; a failure is ignored. */
export function safeRemove(key: string, storage: Storage | null = browserStorage()): void {
  try {
    storage?.removeItem(key);
  } catch {
    // Nothing to do: the value simply stays, as if never removed.
  }
}

/**
 * Lists every stored key.
 * @returns The keys, or an empty list when storage is unavailable.
 */
export function safeKeys(storage: Storage | null = browserStorage()): string[] {
  try {
    if (!storage) return [];
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key !== null) keys.push(key);
    }
    return keys;
  } catch {
    return [];
  }
}
