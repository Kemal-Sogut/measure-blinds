// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Validation for calendar dates that arrive in a request body.
 *
 * The routes checked only the SHAPE (`/^\d{4}-\d{2}-\d{2}$/`), which
 * `2026-02-31` passes. `scheduleWindow` then rolled that over to March 3
 * for the email while Postgres rejected the insert — a customer got an
 * appointment email whose link led nowhere. {@link isRealIsoDate} checks
 * that the date exists on the calendar, by building it and reading it
 * back in UTC (no time zone can shift a date-only round trip there).
 *
 * "Not in the past" is NOT part of the schema, because "today" is a
 * runtime fact; routes compare with `torontoDateISO()` themselves.
 */

import { z } from 'zod';

/**
 * @param value A candidate `YYYY-MM-DD` string.
 * @returns True when it has that exact shape AND names a real date.
 */
export function isRealIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Zod schema for a real calendar date in `YYYY-MM-DD`. */
export const realIsoDate = z.string().refine(isRealIsoDate, 'Use a real date as YYYY-MM-DD');
