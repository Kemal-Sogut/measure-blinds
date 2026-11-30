// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Tests for the public rate limiter: the in-memory fallback, the
 * Cloudflare binding taking over when present, and the rule that two
 * limiters never share a budget.
 */

import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { rateLimit } from './rateLimit';

function appWith(...limiters: Parameters<typeof rateLimit>[]) {
  const app = new Hono();
  limiters.forEach((args, i) => {
    app.use(`/g${i}/*`, rateLimit(...args));
    app.get(`/g${i}/x`, (c) => c.text('ok'));
  });
  return app;
}

const from = (ip: string) => ({ headers: { 'CF-Connecting-IP': ip } });

describe('rateLimit — in-memory fallback', () => {
  it('allows up to the limit, then answers 429 with Retry-After', async () => {
    const app = appWith([2, 60_000]);
    expect((await app.request('/g0/x', from('10.0.0.1'))).status).toBe(200);
    expect((await app.request('/g0/x', from('10.0.0.1'))).status).toBe(200);
    const blocked = await app.request('/g0/x', from('10.0.0.1'));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('counts each IP separately', async () => {
    const app = appWith([1, 60_000]);
    expect((await app.request('/g0/x', from('10.0.0.2'))).status).toBe(200);
    expect((await app.request('/g0/x', from('10.0.0.3'))).status).toBe(200);
  });

  it('gives each limiter its own budget', async () => {
    const app = appWith([1, 60_000], [1, 60_000]);
    expect((await app.request('/g0/x', from('10.0.0.4'))).status).toBe(200);
    // Same IP, different group: not affected by the first group's count.
    expect((await app.request('/g1/x', from('10.0.0.4'))).status).toBe(200);
  });
});

describe('rateLimit — Cloudflare binding', () => {
  it('lets the binding decide, keyed by client IP', async () => {
    const limit = vi.fn(async () => ({ success: true }));
    const app = appWith([1, 60_000, 'LIMITER']);
    const env = { LIMITER: { limit } };
    // Over the in-memory limit of 1, yet allowed: the binding is in charge.
    expect((await app.request('/g0/x', from('10.0.0.5'), env)).status).toBe(200);
    expect((await app.request('/g0/x', from('10.0.0.5'), env)).status).toBe(200);
    expect(limit).toHaveBeenCalledWith({ key: '10.0.0.5' });
  });

  it('answers 429 when the binding refuses', async () => {
    const app = appWith([100, 60_000, 'LIMITER']);
    const env = { LIMITER: { limit: async () => ({ success: false }) } };
    const res = await app.request('/g0/x', from('10.0.0.6'), env);
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
  });

  it('falls back to memory when the binding is absent', async () => {
    const app = appWith([1, 60_000, 'LIMITER']);
    expect((await app.request('/g0/x', from('10.0.0.7'), {})).status).toBe(200);
    expect((await app.request('/g0/x', from('10.0.0.7'), {})).status).toBe(429);
  });
});
