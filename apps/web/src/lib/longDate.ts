// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * "January 5, 2027" from a `YYYY-MM-DD` date, for sentences and customer
 * pages, where a raw ISO date reads as a code.
 *
 * The parts go to the Date constructor one by one: parsing the string whole
 * reads it as UTC, which shows the previous day west of Greenwich.
 */
export function longDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-CA', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}
