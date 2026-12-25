// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for calendar-date validation. */

import { describe, it, expect } from 'vitest';
import { isRealIsoDate, realIsoDate } from './dateInput';

describe('isRealIsoDate', () => {
  it('accepts real dates, including Feb 29 in a leap year', () => {
    expect(isRealIsoDate('2026-11-14')).toBe(true);
    expect(isRealIsoDate('2028-02-29')).toBe(true);
  });

  it('rejects dates the calendar does not have', () => {
    expect(isRealIsoDate('2026-02-31')).toBe(false);
    expect(isRealIsoDate('2026-02-29')).toBe(false);
    expect(isRealIsoDate('2026-13-01')).toBe(false);
    expect(isRealIsoDate('2026-00-10')).toBe(false);
    expect(isRealIsoDate('2026-04-31')).toBe(false);
  });

  it('rejects anything not shaped YYYY-MM-DD', () => {
    expect(isRealIsoDate('14/11/2026')).toBe(false);
    expect(isRealIsoDate('2026-1-4')).toBe(false);
    expect(isRealIsoDate('')).toBe(false);
  });

  it('works as a Zod schema', () => {
    expect(realIsoDate.safeParse('2026-11-14').success).toBe(true);
    expect(realIsoDate.safeParse('2026-02-31').success).toBe(false);
  });
});
