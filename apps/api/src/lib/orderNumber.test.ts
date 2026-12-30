// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for order-number formatting and for choosing the next free one. */

import { describe, it, expect } from 'vitest';
import { generateOrderNumber, nextOrderSequence, orderNumberPattern, parseDateOnly } from './orderNumber';

const FRIDAY = parseDateOnly('2026-07-03');

describe('order numbers', () => {
  it('formats day initial, date, sequence and year', () => {
    expect(generateOrderNumber(FRIDAY, 1)).toBe('F0307-126');
    expect(generateOrderNumber(FRIDAY, 12)).toBe('F0307-1226');
    expect(orderNumberPattern(FRIDAY)).toBe('F0307-%26');
  });

  it('starts at 1 on a day with no orders', () => {
    expect(nextOrderSequence(FRIDAY, [])).toBe(1);
  });

  it('continues after the highest number, whatever was deleted below it', () => {
    expect(nextOrderSequence(FRIDAY, ['F0307-926', 'F0307-1126', 'F0307-1026'])).toBe(12);
  });

  it('ignores other dates, other years and anything malformed', () => {
    expect(nextOrderSequence(FRIDAY, ['S0407-926', 'F0307-925', 'F0307-x26', 'F0307-226'])).toBe(3);
  });
});
