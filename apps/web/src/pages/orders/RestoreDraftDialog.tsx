// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

import Button from '../../components/ui/Button';
import Modal from '../../components/ui/Modal';
import { displayName } from '../../lib/customerName';
import { draftSavedLabel, type StoredOrderDraft } from './orderDraftStore';

/**
 * Offers unsaved edits found on this device (`orderDraftStore.ts`) back to
 * the staff member who opens the order.
 *
 * It cannot be dismissed. Closing it would leave the stored copy to be
 * overwritten by the next edit, so an accidental tap beside the dialog
 * could lose a measured house; the copy is deleted ONLY by the Discard
 * button. Leaving the page without answering keeps it, and it is offered
 * again next time.
 *
 * It lives in the order page, not in the app-wide `useConfirm` dialog, so
 * it disappears with the page and cannot be answered from another one.
 * The message names the customer and the item count because every order
 * not saved yet shares one slot: the copy may belong to a different
 * customer than the one about to be entered.
 *
 * @param draft     The stored copy, or null when there is nothing to offer.
 * @param onRestore Puts the copy into the editor.
 * @param onDiscard Deletes the copy.
 */
export default function RestoreDraftDialog({
  draft,
  onRestore,
  onDiscard,
}: {
  draft: StoredOrderDraft | null;
  onRestore: (draft: StoredOrderDraft) => void;
  onDiscard: () => void;
}) {
  if (!draft) return null;
  const count = draft.items.length;
  return (
    <Modal
      open
      dismissible={false}
      size="sm"
      title="Restore unsaved changes?"
      footer={
        <>
          <Button variant="secondary" onClick={onDiscard}>
            Discard
          </Button>
          <Button onClick={() => onRestore(draft)}>Restore</Button>
        </>
      }
    >
      <p className="break-words text-14px text-text-secondary">
        This device has changes that were never saved, from {draftSavedLabel(draft.savedAt)}:{' '}
        {draft.customer ? displayName(draft.customer) : 'no customer chosen'}, {count} {count === 1 ? 'item' : 'items'}.
        Discard deletes them for good.
      </p>
    </Modal>
  );
}
