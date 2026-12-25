// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Tests for what a sign-out removes from the device. Unsaved order edits
 * go only when someone signs out on purpose: an expired session ends in
 * the middle of a save, which is exactly when the copy is needed.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  listener: null as null | ((event: string, session: unknown) => void),
  signOut: vi.fn(async (): Promise<{ error: unknown }> => ({ error: null })),
  clearAllDrafts: vi.fn(),
  clearExpiredDrafts: vi.fn(),
  clearCache: vi.fn(),
}));
vi.mock('../lib/supabaseClient', () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: { access_token: 't' } } }),
      onAuthStateChange: (fn: (event: string, session: unknown) => void) => {
        h.listener = fn;
      },
      signOut: h.signOut,
    },
  },
}));
vi.mock('../pages/orders/orderDraftStore', () => ({
  clearAllDrafts: h.clearAllDrafts,
  clearExpiredDrafts: h.clearExpiredDrafts,
}));
vi.mock('../lib/queryClient', () => ({ queryClient: { clear: h.clearCache } }));

import { useAuth } from './useAuth';

beforeEach(async () => {
  await useAuth.getState().initialize();
  h.clearAllDrafts.mockClear();
  h.clearCache.mockClear();
});

describe('useAuth and unsaved order edits', () => {
  it('sweeps expired copies at app start', () => {
    expect(h.clearExpiredDrafts).toHaveBeenCalledTimes(1);
  });

  it('keeps the copies when the session ends by itself, but drops cached data', () => {
    h.listener!('SIGNED_OUT', null);
    expect(useAuth.getState().status).toBe('unauthenticated');
    expect(h.clearCache).toHaveBeenCalledTimes(1);
    expect(h.clearAllDrafts).not.toHaveBeenCalled();
  });

  it('removes them when someone signs out', async () => {
    await useAuth.getState().signOut();
    expect(h.clearAllDrafts).toHaveBeenCalledTimes(1);
  });

  it('keeps them when the sign-out itself failed, since the user is still signed in', async () => {
    h.signOut.mockResolvedValueOnce({ error: new Error('offline') });
    await useAuth.getState().signOut();
    expect(h.clearAllDrafts).not.toHaveBeenCalled();
  });

  it('does not drop cached data on a token refresh', () => {
    h.listener!('TOKEN_REFRESHED', { access_token: 't2' });
    expect(h.clearCache).not.toHaveBeenCalled();
  });
});
