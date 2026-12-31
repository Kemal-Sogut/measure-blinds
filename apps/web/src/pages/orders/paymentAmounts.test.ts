// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for the payment sheet's one-tap amounts and overpayment warning. */

import { describe, it, expect } from 'vitest';
import { overpaymentWarning, paymentShortcuts } from './paymentAmounts';

describe('paymentShortcuts', () => {
  it('offers the 50% deposit and the full balance on an unpaid order', () => {
    expect(paymentShortcuts(395.61, 0)).toEqual([
      { label: '50% deposit', amount: 197.81 },
      { label: 'Full balance', amount: 395.61 },
    ]);
  });

  it('offers what is left of a part-paid deposit', () => {
    expect(paymentShortcuts(1000, 200)).toEqual([
      { label: 'Rest of deposit', amount: 300 },
      { label: 'Full balance', amount: 800 },
    ]);
  });

  it('offers only the balance once the deposit is in, and nothing when settled', () => {
    expect(paymentShortcuts(1000, 500)).toEqual([{ label: 'Full balance', amount: 500 }]);
    expect(paymentShortcuts(100.3, 33.5 + 33.4 + 33.4)).toEqual([]);
    expect(paymentShortcuts(100, 150)).toEqual([]);
  });
});

describe('overpaymentWarning', () => {
  it('warns only above the balance', () => {
    expect(overpaymentWarning('550', 500)).toBe('This is $50.00 more than the balance due.');
    expect(overpaymentWarning('500', 500)).toBeNull();
    expect(overpaymentWarning('', 500)).toBeNull();
    expect(overpaymentWarning('abc', 500)).toBeNull();
  });

  it('counts the whole amount when nothing is owed', () => {
    expect(overpaymentWarning('20', -10)).toBe('This is $20.00 more than the balance due.');
  });
});
