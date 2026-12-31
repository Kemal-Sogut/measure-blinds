// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for the email switches: who decides, what is accepted, what is logged. */

import { describe, it, expect } from 'vitest';
import {
  EMAIL_KINDS,
  describeSwitchChange,
  emailOffMessage,
  isEmailOn,
  orderSwitchesSchema,
  shopSwitchesSchema,
} from './emailSwitches';

const row = (email_switches: unknown) => ({ email_switches });

describe('EMAIL_KINDS', () => {
  // The web twin pins the same two lists. Change both together.
  it('lists every email, and which of them an order can switch', () => {
    const kinds = Object.entries(EMAIL_KINDS);
    expect(kinds.filter(([, k]) => k.perOrder).map(([id]) => id)).toEqual([
      'estimate', 'invoice', 'receipt', 'warranty', 'cancellation_denied',
      'install_proposal', 'install_reminder', 'install_cancelled', 'review_request',
      'staff_confirmed', 'staff_cancellation', 'staff_install_answer',
    ]);
    expect(kinds.filter(([, k]) => !k.perOrder).map(([id]) => id)).toEqual([
      'visit_booked', 'visit_reminder', 'visit_cancelled', 'lead_proposal', 'staff_visit_answer', 'staff_lead',
    ]);
  });
});

describe('isEmailOn', () => {
  it('is on when nobody has said anything', () => {
    expect(isEmailOn('warranty', { shop: row({}), order: row({}) })).toBe(true);
    expect(isEmailOn('warranty', { shop: null })).toBe(true);
    expect(isEmailOn('warranty', { shop: {} })).toBe(true);
  });

  it('follows the shop, and lets the order overrule it both ways', () => {
    expect(isEmailOn('warranty', { shop: row({ warranty: false }), order: row({}) })).toBe(false);
    expect(isEmailOn('warranty', { shop: row({ warranty: false }), order: row({ warranty: true }) })).toBe(true);
    expect(isEmailOn('warranty', { shop: row({}), order: row({ warranty: false }) })).toBe(false);
    expect(isEmailOn('receipt', { shop: row({}), order: row({ warranty: false }) })).toBe(true);
  });

  it('ignores a stored value that is not true or false', () => {
    expect(isEmailOn('warranty', { shop: row({ warranty: 'no' }), order: row(null) })).toBe(true);
  });
});

describe('what may be stored', () => {
  it('refuses unknown emails and non-boolean values', () => {
    expect(shopSwitchesSchema.safeParse({ staff_lead: false }).success).toBe(true);
    expect(shopSwitchesSchema.safeParse({ newsletter: false }).success).toBe(false);
    expect(shopSwitchesSchema.safeParse({ warranty: 'off' }).success).toBe(false);
  });

  it('refuses an email that does not belong to an order on an order', () => {
    expect(orderSwitchesSchema.safeParse({ warranty: false }).success).toBe(true);
    expect(orderSwitchesSchema.safeParse({ staff_lead: false }).success).toBe(false);
  });
});

describe('wording', () => {
  it('says which email is off and where to turn it on', () => {
    expect(emailOffMessage('invoice', 'F0307-126')).toBe(
      'The "Invoice" email is turned off for F0307-126, so nothing was sent. Turn it on under Emails on the order page.'
    );
  });

  it('logs only what changed', () => {
    expect(describeSwitchChange({ invoice: false, receipt: true }, { warranty: false, receipt: true })).toBe(
      'Emails for this order changed: Invoice follows the shop; Warranty certificate off.'
    );
    expect(describeSwitchChange({ warranty: false }, { warranty: false })).toBeNull();
    expect(describeSwitchChange(undefined, {})).toBeNull();
  });
});
