// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Server-side order number generation (IMPLEMENTATION.md §4).
 *
 * Format: {DayInitial}{DD}{MM}-{N}{YY}, e.g. "T0408-126" = Tuesday
 * Aug 4, 1st order of that day, 2026. N is one more than the highest
 * number already used for that date, so deleting orders never makes the
 * next number collide with one that is still there.
 *
 * Generation reads existing rows and can therefore race under
 * concurrent creates — the `orders_order_number_key` UNIQUE index
 * is the hard guarantee, and the POST route retries with an
 * incremented N when the insert hits a duplicate (Postgres 23505).
 */

/** Maps JS getDay() index (0=Sunday) to the day initial. */
const DAY_INITIALS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;

/** The parts around N for one date: `['T0408-', '26']`. */
function numberFrame(date: Date): [head: string, year: string] {
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  return [`${DAY_INITIALS[date.getDay()]}${dd}${mm}-`, String(date.getFullYear()).slice(-2)];
}

/** An `ilike` pattern matching every order number of one date: `T0408-%26`. */
export function orderNumberPattern(date: Date): string {
  return numberFrame(date).join('%');
}

/**
 * The N the next order of this date should try first.
 *
 * @param date The order date.
 * @param taken Order numbers already in use; other dates are ignored.
 * @returns One more than the highest N in use, or 1 when there is none.
 */
export function nextOrderSequence(date: Date, taken: string[]): number {
  const [head, year] = numberFrame(date);
  const used = taken
    .filter((n) => n.startsWith(head) && n.endsWith(year))
    .map((n) => n.slice(head.length, -year.length))
    .filter((n) => /^\d+$/.test(n))
    .map(Number);
  return Math.max(0, ...used) + 1;
}

/**
 * Formats an order number for the given date and daily sequence count.
 *
 * @param date - The estimate date (parsed as local server date)
 * @param countOfDay - 1-based sequence number within that date
 */
export function generateOrderNumber(date: Date, countOfDay: number): string {
  return numberFrame(date).join(String(countOfDay));
}

/**
 * Parses a YYYY-MM-DD date string as a timezone-neutral local Date
 * (avoids the UTC-midnight shift of `new Date('YYYY-MM-DD')`).
 */
export function parseDateOnly(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}
