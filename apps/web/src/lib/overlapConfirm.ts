// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

import { ApiError } from './api';

/**
 * Wraps a visit booking so an overlap becomes a question, not a dead end.
 *
 * The Worker refuses to book a visit into an hour that already has one
 * (409, `code: 'slot_taken'`) unless the request carries `force: true`.
 * This sends the booking without `force`; if that exact refusal comes
 * back it asks the staff member (the Worker's message names the other
 * visit's time) and, on yes, sends once more WITH `force`. Declining
 * rethrows the refusal, so the caller's normal error path runs. Any
 * other error passes through untouched.
 *
 * Shared by the three hooks that book a visit (`useCreateAppointment`,
 * `useReproposeAppointment`, `useProposeLeadVisit`) so they cannot drift.
 *
 * @param ask  Shows the message and resolves true to book anyway.
 * @param send Performs the request; receives whether to force it.
 */
export async function withOverlapConfirm<T>(
  ask: (message: string) => Promise<boolean>,
  send: (force: boolean) => Promise<T>
): Promise<T> {
  try {
    return await send(false);
  } catch (e) {
    if (e instanceof ApiError && e.code === 'slot_taken' && (await ask(e.message))) {
      return send(true);
    }
    throw e;
  }
}
