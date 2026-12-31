// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Pins how money is printed on every PDF document. */

import { describe, it, expect } from 'vitest';
import { money } from './pdf';

describe('money', () => {
  it('separates thousands and always prints cents', () => {
    expect(money(1234.5)).toBe('$1,234.50');
    expect(money(40)).toBe('$40.00');
    expect(money(1234567.891)).toBe('$1,234,567.89');
  });
});
