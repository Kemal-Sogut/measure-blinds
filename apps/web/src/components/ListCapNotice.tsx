// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

import type { ReactNode } from 'react';
import { isListCapped } from '../lib/listCap';

/**
 * One-line notice above a list that the Worker may have cut short
 * (see `lib/listCap.ts`). Renders nothing while the list is under its
 * limit, so it costs no space in the normal case.
 *
 * A full-width block of plain text that wraps: it sits above the list,
 * never beside a row, so it cannot squeeze anything (AI_GUIDELINES §11).
 *
 * @param shown    Rows on screen (before any client-side paging).
 * @param cap      The endpoint's limit.
 * @param children The sentence to show, e.g. which rows these are.
 */
export default function ListCapNotice({ shown, cap, children }: { shown: number; cap: number; children: ReactNode }) {
  if (!isListCapped(shown, cap)) return null;
  return (
    <p className="mb-3 rounded-md border border-border-light bg-surface-sunken px-3 py-2 text-13px text-text-secondary">
      {children}
    </p>
  );
}
