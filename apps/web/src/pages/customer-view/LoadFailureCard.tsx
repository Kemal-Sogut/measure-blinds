// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

import type { LoadFailure } from './loadFailure';

/**
 * Full-page card for a load that failed on a public page.
 *
 * Shared by `CustomerView`, `AppointmentView` and `CustomerPortal` so
 * the three say the same thing the same way. Mirrors the pages' own
 * terminal `Message` card (same shell classes) and adds a "Try again"
 * button when the failure is one a second attempt could fix — see
 * `classifyLoadFailure`. The button is full-width so it stays a
 * comfortable target on a 375px phone and can never be squeezed by the
 * text above it.
 *
 * @param failure What went wrong, already worded.
 * @param onRetry Called when the customer taps "Try again"; the page
 *                clears its failure state and loads again.
 */
export default function LoadFailureCard({ failure, onRetry }: { failure: LoadFailure; onRetry: () => void }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-muted px-4">
      <div className="w-full max-w-md rounded-2xl bg-surface-elevated p-8 text-center shadow-md">
        <div className="mb-3 text-4xl">{failure.icon}</div>
        <h1 className="mb-2 break-words text-xl font-semibold text-text-primary">{failure.title}</h1>
        <p className="break-words text-text-secondary">{failure.body}</p>
        {failure.kind === 'retry' && (
          <button
            type="button"
            onClick={onRetry}
            className="mt-5 flex h-12 w-full items-center justify-center rounded-xl bg-brand-600 text-15px font-semibold text-white hover:bg-brand-700"
          >
            Try again
          </button>
        )}
      </div>
    </div>
  );
}
