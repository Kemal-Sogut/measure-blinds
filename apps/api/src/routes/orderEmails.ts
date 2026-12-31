// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * One order's email switches: `PUT /api/orders/:id/email-switches`.
 *
 * Mounted beside `routes/orders.ts` under the same prefix and behind the
 * same auth, in its own file because that one is far past the size limit.
 * There is no GET: the order detail already returns `email_switches`.
 *
 * The body replaces the whole set. An email left out follows the shop
 * default, so clearing an exception needs no special value. Allowed at
 * every stage: it changes no price, no status and no `content_version`, so
 * it never collides with an open order editor.
 */

import { Hono } from 'hono';
import { z } from 'zod';
import { describeSwitchChange, orderSwitchesSchema } from '../lib/emailSwitches';
import { logOrderEvent } from '../lib/orderLog';
import { createSupabaseAdmin } from '../lib/supabase';
import type { AuthVariables } from '../middleware/auth';
import type { Env } from '../index';

const app = new Hono<{ Bindings: Env; Variables: AuthVariables }>();

const bodySchema = z.object({ email_switches: orderSwitchesSchema }).strict();

/** Replaces the order's exceptions and logs what changed. 400 bad body, 404 unknown order. */
app.put('/:id/email-switches', async (c) => {
  const parsed = bodySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return c.json({ error: `${issue?.path.join('.') || 'payload'}: ${issue?.message ?? 'invalid'}` }, 400);
  }
  const { email_switches } = parsed.data;
  const id = c.req.param('id');
  const sb = createSupabaseAdmin(c.env);

  const { data: before, error: readError } = await sb
    .from('orders')
    .select('id, email_switches')
    .eq('id', id)
    .maybeSingle();
  if (readError) return c.json({ error: readError.message }, 500);
  if (!before) return c.json({ error: 'Order not found' }, 404);

  const { error } = await sb.from('orders').update({ email_switches }).eq('id', id);
  if (error) return c.json({ error: error.message }, 500);

  const change = describeSwitchChange(before.email_switches, email_switches);
  if (change) await logOrderEvent(sb, id, change);
  return c.json({ data: { id, email_switches } });
});

export default app;
