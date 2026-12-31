// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for the email switch pages' rules: the list, who decides, and what is saved. */

import { describe, it, expect } from 'vitest';
import {
  EMAIL_GROUPS,
  EMAIL_KINDS,
  isEmailOn,
  orderChoice,
  withOrderChoice,
  withShopSwitch,
} from './emailSwitches';

describe('EMAIL_KINDS', () => {
  // The Worker's suite pins the same two lists. Change both together.
  it('lists every email, and which of them an order can switch', () => {
    const kinds = Object.entries(EMAIL_KINDS);
    expect(kinds.filter(([, k]) => k.perOrder).map(([id]) => id).sort()).toEqual([
      'estimate', 'invoice', 'receipt', 'warranty', 'cancellation_denied',
      'install_proposal', 'install_reminder', 'install_cancelled', 'review_request',
      'staff_confirmed', 'staff_cancellation', 'staff_install_answer',
    ].sort());
    expect(kinds.filter(([, k]) => !k.perOrder).map(([id]) => id).sort()).toEqual([
      'visit_booked', 'visit_reminder', 'visit_cancelled', 'lead_proposal', 'staff_visit_answer', 'staff_lead',
    ].sort());
  });

  it('shows every email exactly once', () => {
    expect(EMAIL_GROUPS.flatMap((g) => g.kinds).sort()).toEqual(Object.keys(EMAIL_KINDS).sort());
  });
});

describe('isEmailOn', () => {
  it('asks the order, then the shop, and is on when neither says', () => {
    expect(isEmailOn('warranty', undefined)).toBe(true);
    expect(isEmailOn('warranty', { warranty: false }, {})).toBe(false);
    expect(isEmailOn('warranty', { warranty: false }, { warranty: true })).toBe(true);
    expect(isEmailOn('warranty', {}, { warranty: false })).toBe(false);
  });
});

describe('saving', () => {
  it('stores only what is off for the shop', () => {
    expect(withShopSwitch({ invoice: false }, 'warranty', false)).toEqual({ invoice: false, warranty: false });
    expect(withShopSwitch({ invoice: false, warranty: false }, 'warranty', true)).toEqual({ invoice: false });
  });

  it('stores an order choice, and forgets it when the order follows the shop again', () => {
    const off = withOrderChoice({}, 'warranty', 'off');
    expect([off, orderChoice(off, 'warranty')]).toEqual([{ warranty: false }, 'off']);
    const on = withOrderChoice(off, 'warranty', 'on');
    expect([on, orderChoice(on, 'warranty')]).toEqual([{ warranty: true }, 'on']);
    expect(withOrderChoice(on, 'warranty', 'shop')).toEqual({});
    expect(orderChoice(undefined, 'warranty')).toBe('shop');
  });
});
