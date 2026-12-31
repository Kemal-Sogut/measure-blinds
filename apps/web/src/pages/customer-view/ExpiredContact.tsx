// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * How to reach the shop, under the "This estimate has expired" message.
 *
 * Phone and email come from company settings through the public payload. A
 * missing one is left out, and with neither the card stays as it was.
 */

import { newQuoteMailto } from './newQuoteMailto';

export default function ExpiredContact({
  company,
  orderNumber,
}: {
  company: { phone: string; email: string } | null;
  orderNumber: string;
}) {
  const phone = (company?.phone ?? '').trim();
  const email = (company?.email ?? '').trim();
  if (!phone && !email) return null;
  return (
    <div className="mt-5 flex flex-col gap-2">
      {email && (
        <a
          href={newQuoteMailto(email, orderNumber)}
          className="flex h-11 items-center justify-center rounded-md bg-brand-600 px-5 text-sm font-semibold text-white hover:bg-brand-700"
        >
          Ask for a new quote
        </a>
      )}
      {phone && (
        <a
          href={`tel:${phone.replace(/[^\d+]/g, '')}`}
          className="flex h-11 items-center justify-center rounded-md border border-border-input px-5 text-sm font-semibold text-text-primary hover:bg-surface-sunken"
        >
          Call {phone}
        </a>
      )}
      {email && <p className="break-all text-13px text-text-muted">{email}</p>}
    </div>
  );
}
