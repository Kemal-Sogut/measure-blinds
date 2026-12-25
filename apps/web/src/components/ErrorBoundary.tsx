// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

import { Component, type ErrorInfo, type ReactNode } from 'react';

/**
 * The app's single error boundary, mounted in `App.tsx` around every
 * route — staff pages and the public customer pages alike.
 *
 * Without one, any error thrown while rendering unmounts the whole React
 * tree and leaves a blank white page with no way forward. That includes
 * the most common production failure of a lazily-loaded SPA: after a
 * deploy, a tab opened earlier asks for a JavaScript chunk that no longer
 * exists. The fallback therefore offers a reload, which fetches the
 * current build and fixes that case outright.
 *
 * A class component because React has no hook for catching render
 * errors. The error is logged to the console (there is no error-tracking
 * service) and never shown: it can contain internals, and the reader may
 * be a customer.
 */
export default class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Unhandled render error:', error, info.componentStack);
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface-muted px-4">
        <div className="w-full max-w-md rounded-2xl bg-surface-elevated p-8 text-center shadow-md">
          <div className="mb-3 text-4xl">⚠️</div>
          <h1 className="mb-2 text-xl font-semibold text-text-primary">Something went wrong</h1>
          <p className="text-text-secondary">
            This page hit a problem. Reloading usually fixes it. If it keeps happening, please contact us.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-5 flex h-12 w-full items-center justify-center rounded-xl bg-brand-600 text-15px font-semibold text-white hover:bg-brand-700"
          >
            Reload the page
          </button>
        </div>
      </div>
    );
  }
}
