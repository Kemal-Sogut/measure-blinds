// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

import { Link } from 'react-router-dom';

/**
 * The catch-all route (`path="*"` in `App.tsx`).
 *
 * Before it existed an address that matched no route rendered nothing at
 * all. The people most likely to land here are customers whose emailed
 * link was cut short by a mail client (`/customer/` with no token), so
 * the wording is for them, with one quiet link for staff. It is public:
 * it must not reveal anything and must not require a session.
 */
export default function NotFound() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-muted px-4">
      <div className="w-full max-w-md rounded-2xl bg-surface-elevated p-8 text-center shadow-md">
        <div className="mb-3 text-4xl">🔍</div>
        <h1 className="mb-2 text-xl font-semibold text-text-primary">Page not found</h1>
        <p className="text-text-secondary">
          This address isn’t complete. If you followed a link from an email, open the email again and tap the button
          rather than a copied link — or contact us and we’ll send a new one.
        </p>
        <Link to="/" className="mt-5 inline-block text-sm font-medium text-brand-600 underline underline-offset-2">
          Staff sign-in
        </Link>
      </div>
    </div>
  );
}
