// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * The one way an unauthenticated route (`/public/*`, `/intake/*`) reports
 * an internal failure.
 *
 * Postgres and PostgREST error messages name tables, columns and
 * constraints. Returning them to an anonymous caller hands out a map of
 * the schema for nothing. The real message goes to the Worker log, where
 * staff can read it (`wrangler tail`), and the caller gets one neutral
 * sentence. Authenticated `/api/*` routes are staff-only and keep their
 * specific messages. `lib/publicErrors.test.ts` scans the public route
 * modules so a raw `error.message` response cannot creep back in.
 */

import type { Context } from 'hono';

/** The only failure text an unauthenticated caller is shown for a 500. */
export const PUBLIC_FAILURE_MESSAGE = 'Something went wrong. Please try again.';

/**
 * Logs an internal failure and builds the generic 500 for it.
 *
 * @param c     The request context.
 * @param scope A short label for the log line (e.g. `'confirm'`), so the
 *              Worker log says which public action failed.
 * @param error The database error object, a thrown `Error`, or nothing;
 *              anything without a string `message` logs as `unknown error`.
 * @returns A 500 response whose body is `{ error: PUBLIC_FAILURE_MESSAGE }`.
 */
export function publicFailure(c: Context, scope: string, error: unknown): Response {
  const message =
    typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : 'unknown error';
  console.error(`Public route failure (${scope}):`, message);
  return c.json({ error: PUBLIC_FAILURE_MESSAGE }, 500);
}
