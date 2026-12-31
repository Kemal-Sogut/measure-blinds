// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for the wording of the customer's "are you sure" step. */

import { describe, it, expect } from 'vitest';
import { confirmSummary } from './confirmCopy';

describe('confirmSummary', () => {
  it('states the total and the deposit the server quoted', () => {
    expect(confirmSummary(395.61, 197.81)).toBe(
      'You are placing an order for $395.61 (HST included). A deposit of $197.81 starts production.'
    );
  });

  it('formats whole dollars with cents', () => {
    expect(confirmSummary(1200, 600)).toContain('$1,200.00');
    expect(confirmSummary(1200, 600)).toContain('$600.00');
  });

  it('leaves the deposit out when the server did not send one', () => {
    expect(confirmSummary(395.61, undefined)).toBe('You are placing an order for $395.61 (HST included).');
  });
});
