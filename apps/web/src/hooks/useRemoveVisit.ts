// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

import toast from 'react-hot-toast';
import { useConfirm } from '../components/ui';
import { ApiError } from '../lib/api';
import { useDeleteAppointment } from './useCalendar';

/** Wording that differs between the places a visit can be removed from. */
export interface RemoveVisitCopy {
  title: string;
  message: string;
  /** Toast shown once the visit is gone. */
  done: string;
  /** Toast shown when the removal failed with no usable message. */
  failed: string;
}

/**
 * Removing a visit, as staff do it from the calendar lists and from an
 * order's installation panel.
 *
 * Asks first, then deletes; the Worker emails the customer that the visit
 * is cancelled and refuses (502, `code: 'notify_failed'`) when that email
 * cannot be sent. An address that always bounces would make such a visit
 * impossible to remove, so on exactly that refusal this asks a second
 * time and, if staff agree, removes it with `notify: false`. Every other
 * error is a toast and leaves the visit alone.
 *
 * @returns `remove`, which never rejects, and `isPending` for disabling
 *          the button that called it.
 */
export function useRemoveVisit(): {
  remove: (id: string, copy: RemoveVisitCopy) => Promise<void>;
  isPending: boolean;
} {
  const askConfirm = useConfirm();
  const deleteMut = useDeleteAppointment();

  async function remove(id: string, copy: RemoveVisitCopy): Promise<void> {
    const ok = await askConfirm({
      title: copy.title,
      message: copy.message,
      confirmLabel: 'Remove',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      try {
        await deleteMut.mutateAsync({ id });
      } catch (e) {
        if (!(e instanceof ApiError) || e.code !== 'notify_failed') throw e;
        const anyway = await askConfirm({
          title: 'Remove without emailing?',
          message:
            'The cancellation email could not be sent, so the appointment is still booked. ' +
            'If you remove it now the customer is NOT told — please contact them yourself.',
          confirmLabel: 'Remove anyway',
          tone: 'danger',
        });
        if (!anyway) return;
        await deleteMut.mutateAsync({ id, notify: false });
      }
      toast.success(copy.done);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : copy.failed);
    }
  }

  return { remove, isPending: deleteMut.isPending };
}
