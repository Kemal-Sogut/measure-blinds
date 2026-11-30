// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Tests for the public error helper, plus a source scan that keeps raw
 * database messages out of every unauthenticated route module.
 */

import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PUBLIC_FAILURE_MESSAGE, publicFailure } from './publicErrors';

describe('publicFailure', () => {
  it('logs the real error and returns only the generic sentence', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = new Hono();
    app.get('/', (c) => publicFailure(c, 'confirm', { message: 'relation "orders" violates check "x"' }));
    const res = await app.request('/');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: PUBLIC_FAILURE_MESSAGE });
    expect(log).toHaveBeenCalledWith('Public route failure (confirm):', 'relation "orders" violates check "x"');
    log.mockRestore();
  });

  it('copes with a thrown Error and with nothing at all', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = new Hono();
    app.get('/a', (c) => publicFailure(c, 'a', new Error('boom')));
    app.get('/b', (c) => publicFailure(c, 'b', null));
    expect((await app.request('/a')).status).toBe(500);
    expect((await app.request('/b')).status).toBe(500);
    expect(log).toHaveBeenCalledWith('Public route failure (a):', 'boom');
    expect(log).toHaveBeenCalledWith('Public route failure (b):', 'unknown error');
    log.mockRestore();
  });
});

describe('unauthenticated route modules', () => {
  const ROUTES = join(dirname(fileURLToPath(import.meta.url)), '..', 'routes');
  /** `error: error.message`, `error: countError.message`, `error: e.message` and the like. */
  const RAW_MESSAGE = /error:\s*(?:\w+\s+instanceof\s+Error\s*\?\s*)?\w*\.message/;

  it.each(['public.ts', 'publicCustomer.ts', 'leadIntake.ts'])('%s returns no raw error message', (file) => {
    const source = readFileSync(join(ROUTES, file), 'utf8');
    const offending = source.split('\n').filter((line) => RAW_MESSAGE.test(line));
    expect(offending).toEqual([]);
  });
});
