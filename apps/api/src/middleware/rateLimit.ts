// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Rate limiting middleware for public (unauthenticated) API endpoints.
 *
 * Two back ends, chosen per request:
 *
 *   1. A Cloudflare Workers rate-limit BINDING, when the Worker has one
 *      under the given name (`wrangler.toml` `[[ratelimits]]`). Its
 *      counters live in Cloudflare's network, so they survive isolate
 *      restarts and are shared by every isolate in a location — unlike
 *      option 2. (Cloudflare documents them as approximate and per
 *      location; that is fine for an abuse brake.)
 *   2. A fixed-window in-memory counter per client IP. Used by local
 *      `wrangler dev` without the binding and by the test suite. Each
 *      isolate keeps its own window, so in production this alone is only
 *      a noise brake, not a limit an attacker cannot step around.
 *
 * Each call to `rateLimit()` owns its counters: `/public` and `/intake`
 * no longer share one budget per IP, so a customer browsing their
 * estimates cannot use up the lead form's allowance.
 *
 * The limiter throttles abuse; it is not what keeps anything private
 * (capability tokens and Turnstile do that).
 */

import type { MiddlewareHandler } from 'hono';

/**
 * The part of Cloudflare's rate-limit binding this module uses
 * (`env.X.limit({ key })` resolving `{ success }`). Declared locally so
 * the env type and the tests do not depend on the workers-types global.
 */
export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** A single IP's request count within the current fixed window. */
interface WindowEntry {
  /** Epoch ms when the current window ends */
  resetAt: number;
  /** Requests seen in the current window */
  count: number;
}

/** Prevents unbounded memory growth if many unique IPs hit the Worker. */
const MAX_TRACKED_IPS = 10_000;

/** The 429 body, identical for both back ends. */
const TOO_MANY = { error: 'Too many requests. Please try again shortly.' };

/** Narrows an unknown env value to a rate-limit binding, or null when it is not one. */
function asBinding(value: unknown): RateLimitBinding | null {
  return typeof value === 'object' && value !== null && typeof (value as RateLimitBinding).limit === 'function'
    ? (value as RateLimitBinding)
    : null;
}

/**
 * Creates a rate limiting middleware with the given budget.
 *
 * @param limit       Maximum requests per window for the in-memory
 *                    fallback (default 5). The binding's own limit is
 *                    set in `wrangler.toml` and should match.
 * @param windowMs    Window length for the fallback (default 60 s).
 * @param bindingName Name of a rate-limit binding on `c.env`. When it is
 *                    present it decides and the fallback is not consulted.
 * @returns Hono middleware that responds 429 (with `Retry-After`) when the
 *          budget is spent.
 */
export function rateLimit(limit = 5, windowMs = 60_000, bindingName?: string): MiddlewareHandler {
  /** This limiter's own counters, keyed by client IP. */
  const windows = new Map<string, WindowEntry>();

  return async (c, next) => {
    const ip =
      c.req.header('CF-Connecting-IP') ??
      c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() ??
      'unknown';

    const binding = bindingName ? asBinding((c.env as Record<string, unknown> | undefined)?.[bindingName]) : null;
    if (binding) {
      const { success } = await binding.limit({ key: ip });
      if (!success) {
        c.header('Retry-After', '60');
        return c.json(TOO_MANY, 429);
      }
      return next();
    }

    const now = Date.now();
    let entry = windows.get(ip);

    if (!entry || now >= entry.resetAt) {
      if (windows.size >= MAX_TRACKED_IPS) windows.clear();
      entry = { resetAt: now + windowMs, count: 0 };
      windows.set(ip, entry);
    }

    entry.count += 1;
    if (entry.count > limit) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      c.header('Retry-After', String(retryAfterSec));
      return c.json(TOO_MANY, 429);
    }

    return next();
  };
}
