// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * How a public page (`CustomerView`, `AppointmentView`, `CustomerPortal`)
 * describes a load that did not work.
 *
 * These pages used to show "Order not found" for every failure, including
 * a dropped connection, the rate limiter and a server error. A customer
 * on a weak phone signal was told their estimate did not exist. The rule
 * here: only a response that really says "no such thing" (404, or another
 * 4xx) is `not_found`; anything a second attempt could fix is `retry`,
 * and the page then shows a "Try again" button (`LoadFailureCard`).
 *
 * The server's own wording is never shown for a 5xx (it may be internal)
 * and is deliberately not shown for a 404 either: "Estimate not found"
 * under the title "Order not found" tells the customer nothing new, so
 * the body gives the next step instead. Maintenance (503 with
 * `maintenance: true`) is handled before this is called, by
 * `lib/maintenance.ts`.
 */

/** A load failure, ready to render. */
export interface LoadFailure {
  /** `retry` = the link is probably fine; the card offers "Try again". */
  kind: 'not_found' | 'retry';
  /** One emoji shown above the title. */
  icon: string;
  title: string;
  body: string;
}

/** What the page was loading; picks the noun in the wording. */
export type LoadSubject = 'order' | 'appointment' | 'estimates';

const NOUN: Record<LoadSubject, { the: string; title: string }> = {
  order: { the: 'your order', title: 'Order not found' },
  appointment: { the: 'your appointment', title: 'Appointment not found' },
  estimates: { the: 'your estimates', title: 'Estimates not found' },
};

/**
 * Classifies a failed load.
 *
 * @param status  HTTP status, or `null` when the request itself failed
 *                (offline, DNS, blocked).
 * @param subject What was being loaded.
 * @returns The card content and whether a retry should be offered.
 */
export function classifyLoadFailure(status: number | null, subject: LoadSubject): LoadFailure {
  const noun = NOUN[subject];
  if (status === null) {
    return {
      kind: 'retry',
      icon: '📶',
      title: `We couldn’t load ${noun.the}`,
      body: 'Please check your internet connection and try again.',
    };
  }
  if (status === 429) {
    return {
      kind: 'retry',
      icon: '⏳',
      title: 'One moment',
      body: 'Too many requests came from your network just now. Wait a few seconds and try again.',
    };
  }
  if (status >= 500) {
    return {
      kind: 'retry',
      icon: '⚠️',
      title: `We couldn’t load ${noun.the}`,
      body: 'Something went wrong on our side. Please try again in a moment.',
    };
  }
  return {
    kind: 'not_found',
    icon: '🔍',
    title: noun.title,
    body: 'This link may be out of date. Please contact us and we’ll send you a new one.',
  };
}
