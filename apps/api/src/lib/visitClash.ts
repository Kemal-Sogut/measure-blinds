// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Detects a visit booked on top of another.
 *
 * Every visit — estimate or installation — is quoted to the customer as
 * a one-hour arrival window from its start time (`scheduleWindow`), and
 * there is one crew. Nothing stopped two visits being booked into the
 * same hour. The booking routes now look for a clash first and answer
 * 409 `slot_taken` unless the request says `force: true`, which the app
 * sends only after staff confirm they mean it (two addresses on one
 * street, a second installer). It is a guard against accidents, not a
 * rule the business cannot override.
 *
 * Only visits that still stand count: `proposed`, `confirmed` and
 * `change_requested`.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { to12Hour, torontoDateISO } from './timeText';

/** Length of a visit's arrival window, in minutes. */
const VISIT_MINUTES = 60;

/** Statuses of a visit that still occupies its slot. */
const STANDING_STATUSES = ['proposed', 'confirmed', 'change_requested'];

/** Minutes since midnight for `HH:MM` or `HH:MM:SS`. */
function minutesOfDay(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

/**
 * @returns True when two one-hour visits starting at these times overlap.
 *          Back-to-back visits (10:00 and 11:00) do not.
 */
export function visitsOverlap(timeA: string, timeB: string): boolean {
  return Math.abs(minutesOfDay(timeA) - minutesOfDay(timeB)) < VISIT_MINUTES;
}

/**
 * Looks for a standing visit that overlaps the given slot.
 *
 * @param sb        Service-role client.
 * @param date      `YYYY-MM-DD`.
 * @param time      `HH:MM`.
 * @param excludeId The appointment being moved, so it never clashes with itself.
 * @returns The clashing visit's start time (`HH:MM:SS`), or null. A
 *          failed read returns null: the check is a courtesy and must not
 *          block a booking because the lookup hiccupped.
 */
export async function findVisitClash(
  sb: SupabaseClient,
  date: string,
  time: string,
  excludeId?: string
): Promise<string | null> {
  const { data, error } = await sb
    .from('appointments')
    .select('id, appointment_time, status')
    .eq('appointment_date', date)
    .in('status', STANDING_STATUSES);
  if (error) return null;
  const rows = (data ?? []) as Array<{ id: string; appointment_time: string; status: string }>;
  const clash = rows.find(
    (row) =>
      row.id !== excludeId &&
      typeof row.appointment_time === 'string' &&
      STANDING_STATUSES.includes(row.status) &&
      visitsOverlap(row.appointment_time, time)
  );
  return clash ? clash.appointment_time : null;
}

/** Why a booking was refused: the HTTP status and the JSON body to answer with. */
export interface BookingRefusal {
  status: 400 | 409;
  body: { error: string; code?: 'slot_taken' };
}

/**
 * The checks every booking makes BEFORE it emails anyone: the date must
 * not have passed (Toronto calendar), and the hour must be free unless
 * the request forces it. Shared by the three booking routes
 * (`routes/appointments.ts`, `routes/leads.ts`) so they refuse alike.
 *
 * @param input     The requested slot; `force` skips the overlap check only.
 * @param excludeId The appointment being re-timed, which cannot clash with itself.
 * @returns What to answer, or null when the booking may go ahead.
 */
export async function refuseBooking(
  sb: SupabaseClient,
  input: { appointment_date: string; appointment_time: string; force?: boolean },
  excludeId?: string
): Promise<BookingRefusal | null> {
  if (input.appointment_date < torontoDateISO()) {
    return { status: 400, body: { error: 'That date has already passed. Pick today or a later date.' } };
  }
  if (input.force) return null;
  const clash = await findVisitClash(sb, input.appointment_date, input.appointment_time, excludeId);
  if (!clash) return null;
  return {
    status: 409,
    body: {
      error: `Another visit is already booked at ${to12Hour(clash.slice(0, 5))} that day, within the same hour.`,
      code: 'slot_taken',
    },
  };
}
