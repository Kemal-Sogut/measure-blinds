// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for who an activity-trail entry is attributed to. */

import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logOrderEvent } from './orderLog';
import { runAsActor } from './requestActor';

function fakeSb(fail = false) {
  const rows: Array<Record<string, unknown>> = [];
  const sb = {
    from: () => ({
      insert: async (row: Record<string, unknown>) => {
        if (fail) throw new Error('insert failed');
        rows.push(row);
        return { error: null };
      },
    }),
  };
  return { sb: sb as unknown as SupabaseClient, rows };
}

describe('logOrderEvent', () => {
  it('records the signed-in staff member on a staff entry', async () => {
    const f = fakeSb();
    await runAsActor('ann@example.com', () => logOrderEvent(f.sb, 'o1', 'Order edited.'));
    expect(f.rows).toEqual([{ order_id: 'o1', message: 'Order edited.', source: 'staff', actor_email: 'ann@example.com' }]);
  });

  it('never attributes a customer entry to staff', async () => {
    const f = fakeSb();
    await runAsActor('ann@example.com', () => logOrderEvent(f.sb, 'o1', 'Customer confirmed.', 'customer'));
    expect(f.rows[0]).toMatchObject({ source: 'customer', actor_email: '' });
  });

  it('records no actor outside a staff request (cron, webhook)', async () => {
    const f = fakeSb();
    await logOrderEvent(f.sb, 'o1', 'Auto-expired.');
    expect(f.rows[0]).toMatchObject({ actor_email: '' });
  });

  it('still swallows a failed insert', async () => {
    await expect(logOrderEvent(fakeSb(true).sb, 'o1', 'x')).resolves.toBeUndefined();
  });
});
