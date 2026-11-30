// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Unit tests for `torontoDateISO`, the Worker's only source of "today".
 * The cases sit on the hours where the Toronto and UTC calendars
 * disagree, in both winter (UTC-5) and summer (UTC-4).
 */

import { describe, it, expect } from 'vitest';
import { torontoDateISO } from './timeText';

describe('torontoDateISO', () => {
  it('is still the previous day in the evening, winter time', () => {
    // 9:30 PM on Nov 14 in Toronto is already Nov 15 in UTC.
    expect(torontoDateISO(0, new Date('2026-11-15T02:30:00.000Z'))).toBe('2026-11-14');
  });

  it('rolls over at local midnight, winter time', () => {
    expect(torontoDateISO(0, new Date('2026-11-15T04:59:00.000Z'))).toBe('2026-11-14');
    expect(torontoDateISO(0, new Date('2026-11-15T05:00:00.000Z'))).toBe('2026-11-15');
  });

  it('rolls over at local midnight, summer time', () => {
    expect(torontoDateISO(0, new Date('2026-07-15T03:59:00.000Z'))).toBe('2026-07-14');
    expect(torontoDateISO(0, new Date('2026-07-15T04:00:00.000Z'))).toBe('2026-07-15');
  });

  it('applies a day offset', () => {
    const noon = new Date('2026-11-14T17:00:00.000Z');
    expect(torontoDateISO(1, noon)).toBe('2026-11-15');
    expect(torontoDateISO(-2, noon)).toBe('2026-11-12');
  });
});
