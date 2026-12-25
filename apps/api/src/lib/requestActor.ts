// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Who is making the current staff request, available anywhere below the
 * route without being passed down.
 *
 * The activity trail (`order_logs.actor_email`, migration 18) was meant
 * to say who did what, but `logOrderEvent` is called from about sixty
 * places and none of them has the signed-in user to hand. Threading a
 * parameter through all of them — and through every helper in `lib/`
 * that logs — would touch most of the Worker. `AsyncLocalStorage` holds
 * the value for the lifetime of one request instead: `index.ts` sets it
 * right after `requireAuth`, and `lib/orderLog.ts` reads it.
 *
 * Runs on Workers through the `nodejs_compat` flag (`wrangler.toml`).
 * Outside a staff request — the cron jobs, the e-Transfer webhook, the
 * public routes — there is no store and the actor is the empty string,
 * which is also the column's default.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

const actorStore = new AsyncLocalStorage<{ email: string }>();

/**
 * Runs `fn` with `email` as the current actor, across every `await` in it.
 *
 * @param email The verified staff member's email (from the JWT).
 * @param fn    The rest of the request (Hono's `next`).
 * @returns Whatever `fn` returns.
 */
export function runAsActor<T>(email: string, fn: () => T): T {
  return actorStore.run({ email }, fn);
}

/** The current staff actor's email, or `''` outside a staff request. */
export function currentActorEmail(): string {
  return actorStore.getStore()?.email ?? '';
}
