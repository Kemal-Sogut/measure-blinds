// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * TanStack Query hooks for the Calendar tab and the standalone
 * appointments API (`/api/appointments`): the monthly event feed, the
 * per-order installation lookup used by the order page's Installation
 * panel, the per-customer visit list behind the order page's
 * Appointments view, plus the create / re-propose / staff-confirm / delete
 * mutations used by the wizard, the under-grid section lists, and the
 * order page.
 *
 * Follows `useOrders.ts`'s direct-import style deliberately: this file
 * is NOT re-exported from the `hooks/index.ts` barrel, matching the
 * existing convention where `useOrders` is imported directly by
 * consumers rather than centralized.
 */

import {
  useMutation,
  useQuery,
  useQueryClient,
  keepPreviousData,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { apiFetch } from '../lib/api';
import { withOverlapConfirm } from '../lib/overlapConfirm';
import { useConfirm } from '../components/ui';
import type { Appointment, AppointmentKind, CalendarEvent } from '../types';

/** API envelope: every appointments endpoint returns `{ data: T }`. */
interface Envelope<T> {
  data: T;
}

/** Kind filter accepted by the paginated list ('all' = both kinds). */
export type AppointmentKindFilter = AppointmentKind | 'all';

/** Response shape of GET /api/appointments — events plus pager metadata. */
export interface PaginatedAppointments {
  data: CalendarEvent[];
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
}

const CALENDAR_KEY = ['appointments', 'calendar'] as const;

/**
 * Fetches appointments (both kinds) whose date falls within the
 * inclusive `[fromIso, toIso]` range (both `YYYY-MM-DD`), for the
 * visible month (plus the leading/trailing days shown in the 6×7
 * grid). Disabled until both bounds are provided.
 */
export function useCalendarEvents(
  fromIso: string | undefined,
  toIso: string | undefined
): UseQueryResult<CalendarEvent[]> {
  return useQuery({
    queryKey: [...CALENDAR_KEY, fromIso, toIso],
    queryFn: async () => {
      const params = new URLSearchParams({ from: fromIso!, to: toIso! });
      return (await apiFetch<Envelope<CalendarEvent[]>>(`/api/appointments/calendar?${params}`))
        .data;
    },
    enabled: Boolean(fromIso && toIso),
  });
}

/**
 * Paginated appointments feed for the calendar's "See All" page: all
 * appointments (or one kind), newest first, 20 per page. Keeps the
 * previous page on screen while the next loads so the list doesn't
 * flash empty during pagination. Returns the events plus pager
 * metadata (`total`, `total_pages`).
 */
export function useAppointmentsList(
  kind: AppointmentKindFilter,
  page: number
): UseQueryResult<PaginatedAppointments> {
  return useQuery({
    queryKey: [...CALENDAR_KEY, 'list', kind, page],
    queryFn: async () => {
      const params = new URLSearchParams({ kind, page: String(page) });
      return await apiFetch<PaginatedAppointments>(`/api/appointments?${params}`);
    },
    placeholderData: keepPreviousData,
  });
}

/**
 * Every appointment booked for one customer — estimate visits AND
 * installations, across all of their orders — newest first. Drives the
 * order page's Appointments view, where the consultant wants the whole
 * visit history of the person they are quoting, not just this order's
 * installation.
 *
 * Reuses the paginated list route with its `customer_id` filter and
 * reads only the first page (20 rows): a single customer with more than
 * twenty visits is not a real case, and the full list stays one tap away
 * on the calendar's See All page. Keyed under `['appointments', …]` so
 * every appointment mutation's blanket invalidation refreshes it.
 * Disabled until a customer id is known (an unsaved order may have none).
 */
export function useCustomerAppointments(
  customerId: string | undefined
): UseQueryResult<CalendarEvent[]> {
  return useQuery({
    queryKey: ['appointments', 'customer', customerId],
    queryFn: async () => {
      const params = new URLSearchParams({ kind: 'all', page: '1', customer_id: customerId! });
      return (await apiFetch<PaginatedAppointments>(`/api/appointments?${params}`)).data;
    },
    enabled: Boolean(customerId),
  });
}

/**
 * One appointment by id, with its joined customer (full record) and,
 * for installations, the order summary — drives the appointment
 * details page. Disabled until an id is provided.
 */
export function useAppointment(id: string | undefined): UseQueryResult<Appointment> {
  return useQuery({
    queryKey: ['appointments', 'detail', id],
    queryFn: async () =>
      (await apiFetch<Envelope<Appointment>>(`/api/appointments/${id}`)).data,
    enabled: Boolean(id),
  });
}

/**
 * The installation appointment attached to one order (or null when the
 * order has nothing scheduled) — drives the Installation panel on the
 * order page. Disabled until the order id is known.
 */
export function useOrderAppointment(
  orderId: string | undefined
): UseQueryResult<Appointment | null> {
  return useQuery({
    queryKey: ['appointments', 'order', orderId],
    queryFn: async () =>
      (await apiFetch<Envelope<Appointment | null>>(`/api/appointments/order/${orderId}`)).data,
    enabled: Boolean(orderId),
  });
}

/**
 * Shared onSuccess: any appointment mutation refreshes every
 * appointment read (calendar feed + per-order lookups) and the order
 * activity logs (installation mutations append log entries).
 */
function useInvalidateAppointments() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ['appointments'] });
    void qc.invalidateQueries({ queryKey: ['orders', 'logs'] });
  };
}

/**
 * Payload for POST /api/appointments — an estimate visit targets a
 * customer; an installation targets a ready order.
 */
export interface AppointmentCreateInput {
  kind: 'estimate' | 'installation';
  customer_id?: string;
  order_id?: string;
  appointment_date: string;
  appointment_time: string;
  /** Optional personal note included in the customer email. */
  message?: string;
  /** Book although another visit overlaps the hour; sent only after the staff member confirms. */
  force?: boolean;
}

/**
 * The "book anyway?" question for `withOverlapConfirm`, as a hook so the
 * three booking mutations ask it the same way.
 */
export function useAskOverlap(): (message: string) => Promise<boolean> {
  const confirm = useConfirm();
  return (message) =>
    confirm({
      title: 'That hour is already booked',
      message: `${message} Book this visit anyway?`,
      confirmLabel: 'Book anyway',
      cancelLabel: 'Pick another time',
      tone: 'primary',
    });
}

/**
 * Books a visit and emails the proposal to the customer. An hour that
 * is already taken asks "book anyway?" first; declining rejects.
 */
export function useCreateAppointment(): UseMutationResult<
  Appointment,
  Error,
  AppointmentCreateInput
> {
  const askOverlap = useAskOverlap();
  const invalidate = useInvalidateAppointments();
  return useMutation({
    mutationFn: (input) =>
      withOverlapConfirm(askOverlap, async (force) =>
        (
          await apiFetch<Envelope<Appointment>>('/api/appointments', {
            method: 'POST',
            body: JSON.stringify(force ? { ...input, force: true } : input),
          })
        ).data
      ),
    onSuccess: invalidate,
  });
}

/** Payload for POST /api/appointments/:id/propose — a new time. */
export interface AppointmentReproposeInput {
  appointment_date: string;
  appointment_time: string;
  message?: string;
  /** Book although another visit overlaps the hour; sent only after the staff member confirms. */
  force?: boolean;
}

/** Re-proposes a new time for an existing visit (re-emails). */
export function useReproposeAppointment(): UseMutationResult<
  Appointment,
  Error,
  { id: string; input: AppointmentReproposeInput }
> {
  const askOverlap = useAskOverlap();
  const invalidate = useInvalidateAppointments();
  return useMutation({
    mutationFn: ({ id, input }) =>
      withOverlapConfirm(askOverlap, async (force) =>
        (
          await apiFetch<Envelope<Appointment>>(`/api/appointments/${id}/propose`, {
            method: 'POST',
            body: JSON.stringify(force ? { ...input, force: true } : input),
          })
        ).data
      ),
    onSuccess: invalidate,
  });
}

/**
 * Staff-side confirm — records that the customer agreed to the time
 * through another channel (phone, text, in person). No email is sent.
 */
export function useConfirmAppointment(): UseMutationResult<Appointment, Error, string> {
  const invalidate = useInvalidateAppointments();
  return useMutation({
    mutationFn: async (id) =>
      (
        await apiFetch<Envelope<Appointment>>(`/api/appointments/${id}/confirm`, {
          method: 'POST',
        })
      ).data,
    onSuccess: invalidate,
  });
}

/**
 * Removes a visit from the schedule entirely. The Worker emails the
 * customer first and refuses when that fails; `notify: false` skips the
 * email. Screens use it through `useRemoveVisit`, which handles both.
 */
export function useDeleteAppointment(): UseMutationResult<
  { id: string; customer_notified: boolean },
  Error,
  { id: string; notify?: boolean }
> {
  const invalidate = useInvalidateAppointments();
  return useMutation({
    mutationFn: async ({ id, notify = true }) =>
      (
        await apiFetch<Envelope<{ id: string; customer_notified: boolean }>>(
          `/api/appointments/${id}${notify ? '' : '?notify=0'}`,
          { method: 'DELETE' }
        )
      ).data,
    onSuccess: invalidate,
  });
}
