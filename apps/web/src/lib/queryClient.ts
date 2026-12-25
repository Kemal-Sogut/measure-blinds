// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

import { QueryClient } from '@tanstack/react-query';

/**
 * The app's single TanStack Query client.
 *
 * Lives in its own module (it used to be a constant inside `App.tsx`) so
 * `useAuth` can clear it on sign-out: cached customers, orders and inbox
 * messages must not stay in memory for whoever uses the device next.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 2, // field-use resilience: transient network errors retry twice
      staleTime: 1000 * 60 * 5, // 5 minutes
    },
  },
});
