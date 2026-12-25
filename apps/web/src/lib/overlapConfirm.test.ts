// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for the "book anyway?" retry around a `slot_taken` refusal. */

import { describe, it, expect, vi } from 'vitest';

vi.mock('./supabaseClient', () => ({ supabase: { auth: {} } }));

import { ApiError } from './api';
import { withOverlapConfirm } from './overlapConfirm';

const taken = () => new ApiError('Another visit is already booked at 10:30 AM that day, within the same hour.', 409, 'slot_taken');

describe('withOverlapConfirm', () => {
  it('sends once, without force, when there is no clash', async () => {
    const send = vi.fn(async (_force: boolean) => 'ok');
    const ask = vi.fn(async () => true);
    expect(await withOverlapConfirm(ask, send)).toBe('ok');
    expect(send.mock.calls).toEqual([[false]]);
    expect(ask).not.toHaveBeenCalled();
  });

  it('asks, then re-sends with force when staff accept the overlap', async () => {
    const send = vi.fn(async (force: boolean) => {
      if (!force) throw taken();
      return 'booked';
    });
    const ask = vi.fn(async () => true);
    expect(await withOverlapConfirm(ask, send)).toBe('booked');
    expect(send.mock.calls).toEqual([[false], [true]]);
    expect(ask).toHaveBeenCalledWith(expect.stringContaining('10:30 AM'));
  });

  it('rethrows the refusal when staff decline', async () => {
    const send = vi.fn(async () => {
      throw taken();
    });
    await expect(withOverlapConfirm(async () => false, send)).rejects.toMatchObject({ code: 'slot_taken' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('passes every other error straight through', async () => {
    const send = vi.fn(async () => {
      throw new ApiError('Email send failed', 502);
    });
    const ask = vi.fn(async () => true);
    await expect(withOverlapConfirm(ask, send)).rejects.toMatchObject({ status: 502 });
    expect(ask).not.toHaveBeenCalled();
  });
});
