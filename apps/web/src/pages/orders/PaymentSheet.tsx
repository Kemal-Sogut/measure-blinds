// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * The Record payment sheet of the order page.
 *
 * Presentational: `OrderDetail` owns the form state, the request and the
 * duplicate-payment question. Built on the shared `Modal`, which brings the
 * dialog role and label, Escape, focus and the phone/desktop layouts the
 * hand-written sheet lacked.
 *
 * The one-tap amounts are hidden while a received e-Transfer is selected:
 * that payment must be recorded at the amount that arrived.
 */

import DatePicker from '../../components/DatePicker';
import { Button, Modal } from '../../components/ui';
import type { PendingEtransfer } from '../../hooks/useOrders';
import { overpaymentWarning, paymentShortcuts } from './paymentAmounts';
import { money } from './presentationMoney';

export interface PaymentSheetProps {
  open: boolean;
  onClose: () => void;
  /** Order total and amount paid so far, from the server row. */
  total: number;
  paid: number;
  /** Received e-Transfers not matched to an order yet. */
  transfers: PendingEtransfer[];
  /** The e-Transfer this payment applies, if one was tapped. */
  selectedTransferId: string | null;
  onApplyTransfer: (t: PendingEtransfer) => void;
  onDismissTransfer: (id: string) => void;
  dismissing: boolean;
  amount: string;
  onAmount: (value: string) => void;
  date: Date;
  onDate: (value: Date) => void;
  note: string;
  onNote: (value: string) => void;
  saving: boolean;
  onSubmit: () => void;
}

export default function PaymentSheet(p: PaymentSheetProps) {
  const balance = Math.round((p.total - p.paid) * 100) / 100;
  const shortcuts = p.selectedTransferId ? [] : paymentShortcuts(p.total, p.paid);
  const warning = overpaymentWarning(p.amount, balance);

  return (
    <Modal
      open={p.open}
      onClose={p.onClose}
      title="Record payment"
      subtitle={`Balance due ${money(balance)}`}
      footer={
        <>
          <Button variant="secondary" onClick={p.onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={p.onSubmit} disabled={p.saving}>
            {p.saving ? 'Saving…' : 'Record Payment'}
          </Button>
        </>
      }
    >
      {/* Unmatched e-Transfers — tap one to autofill the form below */}
      {p.transfers.length > 0 && (
        <div className="mb-3 rounded-md border border-border-light bg-surface-sunken p-2.5">
          <p className="mb-2 px-1 text-11px font-semibold uppercase tracking-wider text-text-muted">
            Received e-Transfers ({p.transfers.length})
          </p>
          <ul className="flex flex-col gap-1.5">
            {p.transfers.map((t) => {
              const selected = p.selectedTransferId === t.id;
              return (
                <li
                  key={t.id}
                  className={`flex items-center gap-2 rounded-sm border bg-surface px-2.5 py-2 ${
                    selected ? 'border-brand-600' : 'border-border-input'
                  }`}
                >
                  <button type="button" onClick={() => p.onApplyTransfer(t)} className="min-w-0 flex-1 text-left">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="font-mono text-13px font-semibold text-text-primary">{money(t.amount)}</span>
                      <span className="truncate text-12px text-text-secondary">{t.sender || 'Unknown sender'}</span>
                    </span>
                    <span className="mt-0.5 block truncate text-11px text-text-muted">
                      {new Date(t.received_at).toLocaleDateString()}
                      {t.reference_message ? ` · ${t.reference_message}` : ''}
                    </span>
                  </button>
                  {selected && (
                    <span className="shrink-0 rounded-sm bg-brand-100 px-1.5 py-0.5 text-10px font-semibold text-brand-700">
                      Selected
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => p.onDismissTransfer(t.id)}
                    disabled={p.dismissing}
                    aria-label={`Dismiss e-Transfer of ${money(t.amount)}`}
                    title="Dismiss"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-text-muted hover:bg-surface-sunken hover:text-danger disabled:opacity-40"
                  >
                    ✕
                  </button>
                </li>
              );
            })}
          </ul>
          <p className="mt-2 px-1 text-11px text-text-muted">Tap one to fill this form, then Record payment.</p>
        </div>
      )}

      <div className="flex flex-col gap-3">
        <div>
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-text-secondary">Amount</span>
            <input
              autoFocus
              inputMode="decimal"
              value={p.amount}
              onChange={(e) => p.onAmount(e.target.value)}
              placeholder="0.00"
              className="h-11 w-full rounded-md border border-border-input bg-surface px-3 text-right font-mono text-sm"
            />
          </label>
          {shortcuts.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {shortcuts.map((s) => (
                <button
                  key={s.label}
                  type="button"
                  onClick={() => p.onAmount(s.amount.toFixed(2))}
                  className="h-11 flex-1 whitespace-nowrap rounded-md border border-border-input bg-surface px-3 text-13px font-medium text-text-secondary hover:bg-surface-sunken"
                >
                  {s.label} <span className="font-mono">{money(s.amount)}</span>
                </button>
              ))}
            </div>
          )}
          {warning && (
            <p role="status" className="mt-2 text-13px text-warning">
              {warning}
            </p>
          )}
        </div>
        <DatePicker label="Payment date" value={p.date} onChange={p.onDate} />
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-text-secondary">Note (optional)</span>
          <input
            value={p.note}
            onChange={(e) => p.onNote(e.target.value)}
            placeholder="e.g. e-Transfer deposit"
            className="h-11 w-full rounded-md border border-border-input bg-surface px-3 text-sm"
          />
        </label>
      </div>
    </Modal>
  );
}
