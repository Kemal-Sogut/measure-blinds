// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * The staff search box, for customers (`GET /api/customers?q=`) and for
 * orders by customer (`applyListFilters` in `routes/orders.ts`).
 *
 * The search used to compare the WHOLE typed phrase with each field in
 * turn. "John Smith" therefore matched nobody: no single field contains
 * both words. Now the phrase is split into words and EVERY word must
 * match SOME field — the caller adds one `or(...)` per word, and
 * PostgREST ANDs repeated `or` parameters.
 *
 * Phones: a word with three or more digits is also compared, digits
 * only, with `customers.phone_digits` (migration 58), so "6136991837"
 * finds "(613) 699-1837".
 *
 * SECURITY (AI_GUIDELINES §2): every word passes through
 * {@link searchTokens}, which removes the characters that carry meaning
 * inside a PostgREST `or()` filter (`, ( ) . % * \`), before it is
 * embedded in one. Nothing else may build these clauses.
 */

/** Words beyond this many are ignored; five is plenty for a name plus a city. */
export const MAX_SEARCH_TOKENS = 5;

/** Longest search phrase considered. */
const MAX_PHRASE_LENGTH = 100;

/** Customer columns a word is matched against with a case-insensitive "contains". */
const TEXT_COLUMNS = [
  'first_name',
  'last_name',
  'email',
  'phone',
  'shipping_address_line1',
  'shipping_city',
] as const;

/**
 * Splits a typed search into safe words.
 *
 * @param raw The `q` query parameter as received.
 * @returns Up to {@link MAX_SEARCH_TOKENS} distinct, non-empty words with
 *          every PostgREST filter metacharacter removed. Empty when there
 *          is nothing to search for.
 */
export function searchTokens(raw: string): string[] {
  const cleaned = raw.slice(0, MAX_PHRASE_LENGTH).replace(/[,().%*\\]/g, ' ');
  const words = cleaned.split(/\s+/).filter(Boolean);
  return Array.from(new Set(words)).slice(0, MAX_SEARCH_TOKENS);
}

/**
 * Builds the `or()` body that matches ONE word against a customer.
 *
 * @param token A word from {@link searchTokens} (already sanitised).
 * @returns Comma-separated PostgREST conditions, for `query.or(...)`.
 */
export function customerMatchClause(token: string): string {
  const conditions: string[] = TEXT_COLUMNS.map((column) => `${column}.ilike.%${token}%`);
  const digits = token.replace(/\D/g, '');
  if (digits.length >= 3) conditions.push(`phone_digits.ilike.%${digits}%`);
  return conditions.join(',');
}
