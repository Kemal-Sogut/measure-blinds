// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Reminds staff that an e-Transfer which came off this order is still in
 * the pending list, after the order was moved back and confirmed again.
 *
 * Until it is applied the order looks unpaid and the customer's page asks
 * for the deposit a second time. Amber like `EditRequestsCard`: it needs a
 * person, but blocks nothing.
 *
 * Presentational: the parent picks the transfers (`transfersReturnedFrom`)
 * and opens the payment sheet. It goes away when the transfer is applied
 * or dismissed.
 */

import type { PendingEtransfer } from '../../hooks/useOrders';
import { money } from './presentationMoney';

export default function ReturnedTransfersCard({
  transfers,
  onRecord,
}: {
  transfers: PendingEtransfer[];
  /** Opens the payment sheet filled from this transfer. */
  onRecord: (t: PendingEtransfer) => void;
}) {
  if (transfers.length === 0) return null;
  return (
    <section className="rounded-xl border border-warning/30 bg-warning-tint p-4 shadow-md">
      <h2 className="text-15px font-bold text-warning">Payment waiting to go back on</h2>
      <p className="mt-1 text-13px text-text-secondary">
        This came off the order when it was moved back. Record it again so the customer is not asked to pay twice.
      </p>
      <ul className="mt-3 flex flex-col gap-2">
        {transfers.map((t) => (
          <li key={t.id} className="flex flex-col gap-2 rounded-sm bg-surface p-2.5">
            <p className="text-13px text-text-secondary [overflow-wrap:anywhere]">
              <span className="font-mono font-semibold text-text-primary">{money(t.amount)}</span> e-Transfer from{' '}
              {t.sender || 'an unknown sender'}
            </p>
            <button
              type="button"
              onClick={() => onRecord(t)}
              className="h-11 rounded-md border border-border-input bg-surface px-3 text-13px font-medium text-text-secondary hover:bg-surface-sunken"
            >
              Record this payment
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
