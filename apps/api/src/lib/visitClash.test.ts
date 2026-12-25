// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for the one-hour visit overlap rule. */

import { describe, it, expect } from 'vitest';
import { visitsOverlap } from './visitClash';

describe('visitsOverlap', () => {
  it('is true for the same start', () => {
    expect(visitsOverlap('10:00', '10:00:00')).toBe(true);
  });

  it('is true when one starts inside the other’s hour', () => {
    expect(visitsOverlap('10:00', '10:59')).toBe(true);
    expect(visitsOverlap('10:30', '10:00')).toBe(true);
  });

  it('is false for back-to-back visits', () => {
    expect(visitsOverlap('10:00', '11:00')).toBe(false);
    expect(visitsOverlap('11:00', '10:00')).toBe(false);
  });

  it('is false for visits hours apart', () => {
    expect(visitsOverlap('09:00', '14:30')).toBe(false);
  });
});
