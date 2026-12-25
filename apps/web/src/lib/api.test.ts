// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Tests for the API client's failure handling: a request that never
 * answers is cut off with a clear message, a dropped connection is named
 * as such, and a rejected session is signed out.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// `vi.mock` is hoisted above the imports, so anything its factory uses
// must be created with `vi.hoisted` — a plain `const` would not exist yet.
const { signOut } = vi.hoisted(() => ({ signOut: vi.fn(async () => ({ error: null })) }));
vi.mock('./supabaseClient', () => ({
  supabase: {
    auth: {
      getSession: vi.fn(async () => ({ data: { session: { access_token: 'token' } } })),
      signOut,
    },
  },
}));

import { ApiError, apiFetch } from './api';

const realFetch = globalThis.fetch;

beforeEach(() => {
  signOut.mockClear();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.useRealTimers();
});

/** A fetch that never answers, but honours an abort like the real one. */
function hangingFetch(): typeof fetch {
  return ((_url: RequestInfo | URL, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    })) as typeof fetch;
}

describe('apiFetch', () => {
  it('returns the parsed body on success and sends the bearer token', async () => {
    const seen: RequestInit[] = [];
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init ?? {});
      return new Response(JSON.stringify({ data: 1 }), { status: 200 });
    }) as typeof fetch;
    expect(await apiFetch<{ data: number }>('/api/x')).toEqual({ data: 1 });
    expect((seen[0].headers as Record<string, string>).Authorization).toBe('Bearer token');
  });

  it('gives up on a read after 30 seconds', async () => {
    vi.useFakeTimers();
    globalThis.fetch = hangingFetch();
    const pending = apiFetch('/api/x').catch((e) => e);
    await vi.advanceTimersByTimeAsync(0); // let the token lookup resolve, so the timeout timer exists
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await pending;
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 0, code: 'timeout' });
  });

  it('waits longer for a write, and warns that it may have gone through', async () => {
    vi.useFakeTimers();
    globalThis.fetch = hangingFetch();
    let settled = false;
    const pending = apiFetch('/api/x', { method: 'POST', body: '{}' }).catch((e) => {
      settled = true;
      return e;
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await pending;
    expect(error).toMatchObject({ status: 0, code: 'timeout' });
    expect((error as Error).message).toMatch(/may still have gone through/i);
  });

  it('names a dropped connection', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    await expect(apiFetch('/api/x')).rejects.toMatchObject({ status: 0, code: 'network' });
  });

  it('carries the Worker error message and code', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Nope', code: 'version_conflict' }), { status: 409 })) as typeof fetch;
    await expect(apiFetch('/api/x')).rejects.toMatchObject({ message: 'Nope', status: 409, code: 'version_conflict' });
    expect(signOut).not.toHaveBeenCalled();
  });

  it.each([401, 403])('signs the session out on %i', async (status) => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'No access' }), { status })) as typeof fetch;
    await expect(apiFetch('/api/x')).rejects.toMatchObject({ status });
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
  });
});
