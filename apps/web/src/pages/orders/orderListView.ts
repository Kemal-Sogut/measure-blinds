// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * The Orders page's tab, search and page number, kept in the URL so the
 * browser's Back button returns to the list as it was left.
 *
 * Defaults are omitted, so the plain list stays `/orders`. An unknown tab
 * or a bad page number falls back to the default rather than erroring.
 */

import type { OrderTab } from '../../hooks/useOrders';

/** What the list is showing. */
export interface OrderListView {
  tab: OrderTab;
  term: string;
  page: number;
}

const TABS: readonly OrderTab[] = ['confirmed', 'awaiting_payment', 'in_progress', 'ready', 'installed'];

/** Reads the view out of the URL. */
export function parseOrderListView(params: URLSearchParams): OrderListView {
  const tab = params.get('tab') as OrderTab;
  const page = Number(params.get('page'));
  return {
    tab: TABS.includes(tab) ? tab : 'confirmed',
    term: params.get('q') ?? '',
    page: Number.isInteger(page) && page >= 1 ? page : 1,
  };
}

/** Writes the view as search params, leaving defaults out. */
export function orderListViewToSearch(view: OrderListView): Record<string, string> {
  return {
    ...(view.tab === 'confirmed' ? {} : { tab: view.tab }),
    ...(view.term.trim() ? { q: view.term } : {}),
    ...(view.page > 1 ? { page: String(view.page) } : {}),
  };
}
