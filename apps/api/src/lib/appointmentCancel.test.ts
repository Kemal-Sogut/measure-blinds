// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Tests for when a removed visit is announced to the customer, and for
 * the email that announces it.
 */

import { describe, it, expect } from 'vitest';
import {
  buildVisitCancelledHtml,
  shouldAnnounceCancellation,
  visitCancelledSubject,
  type CancellableVisit,
} from './appointmentCancel';

const TODAY = '2026-11-14';
const visit = (over: Partial<CancellableVisit> = {}): CancellableVisit => ({
  kind: 'estimate',
  appointment_date: '2026-11-20',
  appointment_time: '10:00:00',
  status: 'confirmed',
  customer: { first_name: 'Ann', last_name: 'Lee', email: 'ann@example.com', deleted_at: null },
  order: null,
  ...over,
});

describe('shouldAnnounceCancellation', () => {
  it('announces an upcoming visit the customer knows about', () => {
    expect(shouldAnnounceCancellation(visit(), TODAY)).toBe(true);
    expect(shouldAnnounceCancellation(visit({ status: 'proposed' }), TODAY)).toBe(true);
    expect(shouldAnnounceCancellation(visit({ status: 'change_requested' }), TODAY)).toBe(true);
    expect(shouldAnnounceCancellation(visit({ appointment_date: TODAY }), TODAY)).toBe(true);
  });

  it('stays silent about a visit that has already happened', () => {
    expect(shouldAnnounceCancellation(visit({ appointment_date: '2026-11-13' }), TODAY)).toBe(false);
  });

  it('stays silent when there is nobody to tell', () => {
    expect(shouldAnnounceCancellation(visit({ customer: null }), TODAY)).toBe(false);
    expect(shouldAnnounceCancellation(visit({ customer: { first_name: 'Ann', email: '' } }), TODAY)).toBe(false);
    expect(
      shouldAnnounceCancellation(visit({ customer: { email: 'ann@example.com', deleted_at: '2026-11-01T00:00:00Z' } }), TODAY)
    ).toBe(false);
  });
});

describe('visit cancelled email', () => {
  const inputs = {
    company: { name: 'Blinds <Nisa>', email: 'info@blindsnisa.com', phone: '613-699-1837' },
    customerFirstName: 'Ann <script>',
    kind: 'installation' as const,
    orderNumber: 'T1114-126',
    dateText: 'Friday, November 20, 2026',
    startText: '10:00 AM',
    endText: '11:00 AM',
  };

  it('names the visit and the time that no longer applies', () => {
    const html = buildVisitCancelledHtml(inputs);
    expect(html).toContain('Friday, November 20, 2026');
    expect(html).toContain('10:00 AM');
    expect(html).toContain('T1114-126');
  });

  it('escapes everything that came from data', () => {
    const html = buildVisitCancelledHtml(inputs);
    expect(html).not.toContain('<script>');
    expect(html).toContain('Ann &lt;script&gt;');
  });

  it('has a subject that says which kind of visit', () => {
    expect(visitCancelledSubject('installation', 'Friday, November 20, 2026')).toBe(
      'Your installation visit on Friday, November 20, 2026 has been cancelled'
    );
    expect(visitCancelledSubject('estimate', 'Friday, November 20, 2026')).toBe(
      'Your estimate appointment on Friday, November 20, 2026 has been cancelled'
    );
  });
});
