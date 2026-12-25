// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Route tests for the company logo upload: the stored type and file name
 * come from the file's content, and a file that only CLAIMS to be an
 * image is refused before anything is stored.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const uploads: Array<{ path: string; contentType: string }> = [];

vi.mock('../lib/supabase', () => ({
  createSupabaseAdmin: () => ({
    storage: {
      from: () => ({
        upload: async (path: string, _body: ArrayBuffer, options: { contentType: string }) => {
          uploads.push({ path, contentType: options.contentType });
          return { error: null };
        },
        getPublicUrl: (path: string) => ({ data: { publicUrl: `https://cdn.example/${path}` } }),
      }),
    },
    from: () => {
      const b: Record<string, unknown> = {};
      for (const m of ['update', 'eq', 'select']) b[m] = () => b;
      b.single = async () => ({ data: { id: 1, logo_url: 'https://cdn.example/logo' }, error: null });
      return b;
    },
  }),
}));

import settingsApp from './settings';

const ENV = { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'svc' };

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function upload(content: string | Uint8Array<ArrayBuffer>, name: string, declaredType: string) {
  const form = new FormData();
  form.append('file', new File([content], name, { type: declaredType }));
  return settingsApp.request('/company/logo', { method: 'POST', body: form }, ENV);
}

beforeEach(() => {
  uploads.length = 0;
});

describe('POST /api/settings/company/logo', () => {
  it('stores a PNG as a PNG', async () => {
    const res = await upload(PNG_BYTES, 'logo.png', 'image/png');
    expect(res.status).toBe(200);
    expect(uploads).toHaveLength(1);
    expect(uploads[0].contentType).toBe('image/png');
    expect(uploads[0].path).toMatch(/^logo-\d+\.png$/);
  });

  it('ignores the declared type and uses what the bytes are', async () => {
    const res = await upload(PNG_BYTES, 'logo.svg', 'image/svg+xml');
    expect(res.status).toBe(200);
    expect(uploads[0]).toMatchObject({ contentType: 'image/png' });
    expect(uploads[0].path).toMatch(/\.png$/);
  });

  it('refuses an SVG even when it is declared as an image', async () => {
    const res = await upload('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'logo.svg', 'image/svg+xml');
    expect(res.status).toBe(400);
    expect(uploads).toHaveLength(0);
  });

  it('refuses HTML declared as a PNG', async () => {
    const res = await upload('<!doctype html><script>alert(1)</script>', 'logo.png', 'image/png');
    expect(res.status).toBe(400);
    expect(uploads).toHaveLength(0);
  });

  it('still refuses a file over 2 MB', async () => {
    const big = new Uint8Array(2 * 1024 * 1024 + 1);
    big.set(PNG_BYTES);
    const res = await upload(big, 'logo.png', 'image/png');
    expect(res.status).toBe(400);
    expect(uploads).toHaveLength(0);
  });
});
