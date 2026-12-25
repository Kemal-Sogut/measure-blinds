// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for the "this list may be cut short" rule. */

import { describe, it, expect } from 'vitest';
import { CUSTOMER_LIST_CAP, ORDER_LIST_CAP, isListCapped } from './listCap';

describe('isListCapped', () => {
  it('is false below the cap', () => {
    expect(isListCapped(0, 100)).toBe(false);
    expect(isListCapped(99, 100)).toBe(false);
  });

  it('is true at the cap: the server may have held rows back', () => {
    expect(isListCapped(100, 100)).toBe(true);
    expect(isListCapped(101, 100)).toBe(true);
  });

  it('mirrors the Worker limits', () => {
    expect(CUSTOMER_LIST_CAP).toBe(100);
    expect(ORDER_LIST_CAP).toBe(100);
  });
});
