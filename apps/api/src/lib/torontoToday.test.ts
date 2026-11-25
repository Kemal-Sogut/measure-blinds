// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Guard: no production module may derive "today" from the UTC clock.
 *
 * `new Date().toISOString().slice(0, 10)` is the UTC date. The shop runs
 * on Toronto time, so from early evening that expression already says
 * tomorrow — orders were numbered and dated a day ahead, payments dated
 * a day ahead, and estimates expired on the evening of their last valid
 * day. The only correct source is `torontoDateISO()` in `timeText.ts`.
 * This test reads the source tree so the idiom cannot quietly return.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Modules allowed to contain the UTC-date idiom, as `/`-separated paths
 * relative to `src`, each mapped to the EXACT number of matches it may
 * hold. `lib/paymentDuplicate.ts` uses the UTC calendar only as fixed day
 * arithmetic on ISO dates it is given (its `dayNumber` and `dateOf`
 * helpers); it never reads the clock, so it cannot produce a wrong
 * "today". The count is pinned rather than the file exempted, so a third
 * match (a new UTC "today") fails the guard; a lower count means the
 * entry is stale and must be removed or reduced.
 */
const ALLOWED = new Map<string, number>([['lib/paymentDuplicate.ts', 2]]);

/** Every non-test `.ts` file under `dir`, recursively. */
function productionSources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return productionSources(full);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [full] : [];
  });
}

/** `…toISOString().slice(0, 10)` and `…toISOString().split('T')[0]`. */
const UTC_DATE_IDIOM = /toISOString\(\)\s*\.\s*(?:slice\(\s*0\s*,\s*10\s*\)|split\(\s*['"]T['"]\s*\))/g;

describe('the Worker’s notion of "today"', () => {
  it('is never taken from the UTC clock', () => {
    const offenders = productionSources(SRC)
      .map((file) => ({
        path: relative(SRC, file).split(sep).join('/'),
        count: (readFileSync(file, 'utf8').match(UTC_DATE_IDIOM) ?? []).length,
      }))
      .filter(({ path, count }) => count !== (ALLOWED.get(path) ?? 0))
      .map(({ path, count }) => `${path}: ${count} match(es), allowed ${ALLOWED.get(path) ?? 0}`);
    expect(offenders).toEqual([]);
  });
});
