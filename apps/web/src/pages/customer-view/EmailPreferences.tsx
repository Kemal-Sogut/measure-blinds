// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

import { useState } from 'react';
import { useParams } from 'react-router-dom';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:8787';

/**
 * Public page behind the "Stop these emails" link in the review-request
 * email (`/email-preferences/:token`, the customer's link token).
 *
 * One decision, one button. It deliberately does NOT act on load: mail
 * scanners and link previewers open every link in an email, and an
 * opt-out that fires on a GET would unsubscribe people who never asked.
 * The customer taps the button, which POSTs to
 * `/public/customer/:token/review-opt-out`.
 *
 * States: `idle` (the question), `busy`, `done`, and `failed` with a
 * message; "not found" and network problems both land in `failed`, with
 * wording that says which. No personal data is shown — the page never
 * learns who the token belongs to.
 */
export default function EmailPreferences() {
  const { token } = useParams<{ token: string }>();
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'failed'>('idle');
  const [message, setMessage] = useState('');

  async function stop() {
    setState('busy');
    try {
      const res = await fetch(`${API_URL}/public/customer/${token}/review-opt-out`, { method: 'POST' });
      if (res.ok) return setState('done');
      setMessage(
        res.status === 404
          ? 'This link is not valid any more. Reply to the email instead and we’ll take care of it.'
          : 'That didn’t work. Please try again in a moment.'
      );
      setState('failed');
    } catch {
      setMessage('Network problem — please check your connection and try again.');
      setState('failed');
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-muted px-4">
      <div className="w-full max-w-md rounded-2xl bg-surface-elevated p-8 text-center shadow-md">
        {state === 'done' ? (
          <>
            <div className="mb-3 text-4xl">✅</div>
            <h1 className="mb-2 text-xl font-semibold text-text-primary">You’re all set</h1>
            <p className="text-text-secondary">
              We won’t send you review requests. You’ll still get emails about your own orders and appointments.
            </p>
          </>
        ) : (
          <>
            <h1 className="mb-2 text-xl font-semibold text-text-primary">Stop review-request emails?</h1>
            <p className="text-text-secondary">
              We’ll stop asking for a review. Emails about your own orders and appointments are not affected.
            </p>
            {state === 'failed' && (
              <p role="alert" className="mt-4 break-words text-sm text-danger">
                {message}
              </p>
            )}
            <button
              type="button"
              onClick={() => void stop()}
              disabled={state === 'busy'}
              className="mt-5 flex h-12 w-full items-center justify-center rounded-xl bg-brand-600 text-15px font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
            >
              {state === 'busy' ? 'Saving…' : 'Stop these emails'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
