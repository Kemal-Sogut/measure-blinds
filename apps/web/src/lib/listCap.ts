// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * The row limits of the Worker's flat list endpoints, mirrored so a page
 * can tell when it may be looking at a truncated list.
 *
 * `GET /api/customers` returns at most `LIST_LIMIT` (100) rows, A–Z;
 * `GET /api/orders` at most 100, newest first. Neither says so. A list
 * that comes back exactly at its limit has probably been cut, and the
 * page then shows `ListCapNotice` so nobody concludes that a record is
 * missing when it is merely row 101. If a Worker limit changes, change
 * the constant here in the same commit.
 */

/** Mirrors `LIST_LIMIT` in `apps/api/src/routes/customers.ts`. */
export const CUSTOMER_LIST_CAP = 100;

/** Mirrors `.limit(100)` in `GET /` of `apps/api/src/routes/orders.ts`. */
export const ORDER_LIST_CAP = 100;

/**
 * @param shown Rows the endpoint returned.
 * @param cap   That endpoint's limit.
 * @returns True when the list is at (or past) its limit and may be truncated.
 */
export function isListCapped(shown: number, cap: number): boolean {
  return shown >= cap;
}
