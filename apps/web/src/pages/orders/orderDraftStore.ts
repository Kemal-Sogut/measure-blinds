// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * An on-device copy of an order's UNSAVED edits.
 *
 * The order editor is used in customers' homes, on a phone. Twenty
 * measured windows lived only in React state: a swipe back, an
 * accidental reload, or iOS discarding the backgrounded app lost them
 * all, and the leave guard (`useLeaveGuard`) cannot stop any of those on
 * a phone. While the editor is dirty, `OrderDetail` writes its state
 * here (debounced); when the same order is opened again it offers to put
 * the edits back.
 *
 * WHAT IS STORED: exactly the editor state Save is built from — customer,
 * dates, title, discount and the line-item drafts — plus `savedAt` and
 * `baseVersion` (the order's `content_version` when the edits began).
 * `baseVersion` is sent as `expected_version` after a restore, so
 * restoring edits made against an older saved version still triggers the
 * "changed somewhere else" check instead of silently overwriting.
 *
 * PRIVACY: a draft contains a customer's name and address, kept in
 * `localStorage` on a staff device. It is removed on a successful save,
 * when the staff member presses Discard, once older than
 * {@link DRAFT_TTL_MS} (swept at every app start), and — all drafts at
 * once — when someone signs out on purpose (`useAuth.signOut`). An
 * EXPIRED or rejected session does NOT remove drafts: that happens in the
 * middle of a save, exactly when the copy is needed. It is never sent
 * anywhere.
 *
 * REACT KEYS: `nextKey()` restarts at `d1` on every page load, so the
 * keys inside a stored draft can equal keys minted after it is loaded.
 * Two items sharing a key would be edited together. {@link loadDraft}
 * therefore re-keys every item and add-on.
 *
 * VERSIONING: the key carries `v1`. If `ItemDraft` changes shape in a way
 * an old stored draft would break, bump the version; old entries are
 * then simply never read and expire.
 */

import { safeGet, safeKeys, safeRemove, safeSet } from '../../lib/safeStorage';
import type { Customer, DiscountType } from '../../types';
import { nextKey } from './draftKeys';
import type { ItemDraft } from './lineItemDrafts';

/** A draft older than this is discarded unread: seven days. */
export const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Storage key prefix; see VERSIONING above. */
const PREFIX = 'orderDraft:v1:';

/** The editor state kept on the device. */
export interface StoredOrderDraft {
  /** Epoch ms of the last write. */
  savedAt: number;
  /** `Order.content_version` the edits were made against; null for a new order. */
  baseVersion: number | null;
  customer: Customer | null;
  /** `YYYY-MM-DD`. */
  orderDate: string;
  /** `YYYY-MM-DD`, or null when none is chosen. */
  expiryDate: string | null;
  title: string;
  discountType: DiscountType;
  discountValue: string;
  items: ItemDraft[];
  /**
   * The earlier revision loaded into the editor and not yet saved, if any:
   * the next save must still name it, or its locked prices are lost.
   */
  restoreFrom: { id: string; rev_no: number } | null;
}

/** The key for an order's draft; a not-yet-saved order shares the `new` slot. */
function draftKey(orderId: string | undefined): string {
  return `${PREFIX}${orderId ?? 'new'}`;
}

/** True when a parsed value has the shape of a {@link StoredOrderDraft}. */
function isStoredDraft(value: unknown): value is StoredOrderDraft {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.savedAt === 'number' &&
    typeof v.orderDate === 'string' &&
    typeof v.title === 'string' &&
    typeof v.discountValue === 'string' &&
    Array.isArray(v.items) &&
    // An item without its add-on list would crash the editor on restore.
    v.items.every((item) => Array.isArray((item as { addons?: unknown } | null)?.addons))
  );
}

/**
 * Writes the draft for an order.
 * @returns False when storage is unavailable or full (the editor carries on regardless).
 */
export function saveDraft(orderId: string | undefined, draft: StoredOrderDraft, storage?: Storage | null): boolean {
  return safeSet(draftKey(orderId), JSON.stringify(draft), storage);
}

/**
 * Reads the draft for an order.
 *
 * @param now Clock in epoch ms (injectable for tests).
 * @returns The draft, or null when there is none, it has expired, or the
 *          stored value is not a draft — in the last two cases it is
 *          also removed.
 */
export function loadDraft(
  orderId: string | undefined,
  now: number = Date.now(),
  storage?: Storage | null
): StoredOrderDraft | null {
  const key = draftKey(orderId);
  const raw = safeGet(key, storage);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!isStoredDraft(parsed) || now - parsed.savedAt >= DRAFT_TTL_MS) {
    safeRemove(key, storage);
    return null;
  }
  return { ...parsed, items: withFreshKeys(parsed.items), restoreFrom: parsed.restoreFrom ?? null };
}

/** Gives every item and add-on a key unique in this page load; see REACT KEYS above. */
function withFreshKeys(items: ItemDraft[]): ItemDraft[] {
  return items.map((item) => ({
    ...item,
    key: nextKey(),
    addons: item.addons.map((a) => ({ ...a, key: nextKey() })),
  }));
}

/** Removes the draft for one order. */
export function clearDraft(orderId: string | undefined, storage?: Storage | null): void {
  safeRemove(draftKey(orderId), storage);
}

/** Removes every order draft on this device (sign-out). Other keys are left alone. */
export function clearAllDrafts(storage?: Storage | null): void {
  for (const key of safeKeys(storage)) {
    if (key.startsWith(PREFIX)) safeRemove(key, storage);
  }
}

/** Removes the drafts older than {@link DRAFT_TTL_MS}, and any that cannot be read (app start). */
export function clearExpiredDrafts(now: number = Date.now(), storage?: Storage | null): void {
  for (const key of safeKeys(storage)) {
    // `loadDraft` removes what is expired or damaged as a side effect.
    if (key.startsWith(PREFIX)) loadDraft(key.slice(PREFIX.length), now, storage);
  }
}

/** A short "Nov 14, 2:32 p.m."-style label for when a draft was last written. */
export function draftSavedLabel(savedAt: number): string {
  return new Date(savedAt).toLocaleString('en-CA', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}
