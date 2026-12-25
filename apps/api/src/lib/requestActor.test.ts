// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for the per-request actor: visible inside its request, and only there. */

import { describe, it, expect } from 'vitest';
import { currentActorEmail, runAsActor } from './requestActor';

describe('request actor', () => {
  it('is empty outside any request', () => {
    expect(currentActorEmail()).toBe('');
  });

  it('is visible across awaits inside the request', async () => {
    const seen = await runAsActor('ann@example.com', async () => {
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 1));
      return currentActorEmail();
    });
    expect(seen).toBe('ann@example.com');
    expect(currentActorEmail()).toBe('');
  });

  it('keeps concurrent requests apart', async () => {
    const slow = runAsActor('first@example.com', async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return currentActorEmail();
    });
    const fast = runAsActor('second@example.com', async () => currentActorEmail());
    expect(await Promise.all([slow, fast])).toEqual(['first@example.com', 'second@example.com']);
  });
});
