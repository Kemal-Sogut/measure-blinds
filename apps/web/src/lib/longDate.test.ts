// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Pins the long date form and that it never slips a day. */

import { describe, it, expect } from 'vitest';
import { longDate } from './longDate';

describe('longDate', () => {
  it('writes the month out and keeps the calendar day', () => {
    expect(longDate('2027-01-05')).toBe('January 5, 2027');
    expect(longDate('2026-12-31')).toBe('December 31, 2026');
  });
});
