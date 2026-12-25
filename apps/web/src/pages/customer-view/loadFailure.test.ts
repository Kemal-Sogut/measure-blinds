// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Tests for how the public pages describe a failed load: only a real
 * 404 may say "not found"; everything a second attempt could fix must
 * say so and offer one.
 */

import { describe, it, expect } from 'vitest';
import { classifyLoadFailure } from './loadFailure';

describe('classifyLoadFailure', () => {
  it('treats a network failure as retryable, never as "not found"', () => {
    const f = classifyLoadFailure(null, 'order');
    expect(f.kind).toBe('retry');
    expect(f.title).not.toMatch(/not found/i);
    expect(f.body).toMatch(/connection/i);
  });

  it('treats a rate limit as retryable', () => {
    const f = classifyLoadFailure(429, 'order');
    expect(f.kind).toBe('retry');
    expect(f.title).not.toMatch(/not found/i);
  });

  it('treats a server error as retryable', () => {
    for (const status of [500, 502, 503]) {
      expect(classifyLoadFailure(status, 'order').kind).toBe('retry');
    }
  });

  it('says "not found" only for a 404, with the subject named', () => {
    expect(classifyLoadFailure(404, 'order')).toMatchObject({ kind: 'not_found', title: 'Order not found' });
    expect(classifyLoadFailure(404, 'appointment')).toMatchObject({ kind: 'not_found', title: 'Appointment not found' });
    expect(classifyLoadFailure(404, 'estimates')).toMatchObject({ kind: 'not_found', title: 'Estimates not found' });
  });

  it('gives a 404 a next step rather than repeating the title', () => {
    expect(classifyLoadFailure(404, 'order').body).toMatch(/contact us/i);
  });

  it('treats any other client error as not found', () => {
    expect(classifyLoadFailure(400, 'order').kind).toBe('not_found');
  });
});
