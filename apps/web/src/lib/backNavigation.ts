// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Decides when the page header's back chevron follows the browser's
 * history and when it falls back to its fixed link. Pure, so the rule is
 * testable without a DOM; `PageHeader` is the only caller.
 */

/** The parts of a click that say how the user wants a link opened. */
type LinkClick = Pick<MouseEvent, 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>;

/**
 * Whether a chevron click should step back in history (`navigate(-1)`).
 *
 * React Router stores the entry's position in this tab's in-app history
 * as `history.state.idx`, and keeps it across reloads and `replace`
 * navigations. Zero, or no state at all, means the app was opened on this
 * page (a shared link, a new tab): stepping back would leave the app or
 * do nothing, so the caller lets its fixed link navigate instead.
 * `history.length` cannot answer this — it also counts other sites.
 *
 * Modified and non-primary clicks return false so "open in new tab" on
 * the chevron keeps working as a normal link.
 *
 * @param event The click on the chevron.
 * @param historyState `window.history.state` at the time of the click.
 */
export function shouldGoBack(event: LinkClick, historyState: unknown): boolean {
  if (event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  const idx = (historyState as { idx?: unknown } | null)?.idx;
  return typeof idx === 'number' && idx > 0;
}
