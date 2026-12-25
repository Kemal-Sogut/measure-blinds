// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Tests for the staff search: how a typed phrase becomes words, and what
 * each word is matched against.
 */

import { describe, it, expect } from 'vitest';
import { MAX_SEARCH_TOKENS, customerMatchClause, searchTokens } from './searchTerms';

describe('searchTokens', () => {
  it('splits a full name into words', () => {
    expect(searchTokens('  John   Smith ')).toEqual(['John', 'Smith']);
  });

  it('strips the characters that have meaning inside a PostgREST or() filter', () => {
    expect(searchTokens('a,b(c)d.e%f*g\\h')).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].slice(0, MAX_SEARCH_TOKENS));
  });

  it('turns a formatted phone into words that still match it', () => {
    expect(searchTokens('(613) 699-1837')).toEqual(['613', '699-1837']);
  });

  it('drops repeats and caps the number of words', () => {
    expect(searchTokens('a a b c d e f g')).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('returns nothing for an empty or punctuation-only search', () => {
    expect(searchTokens('')).toEqual([]);
    expect(searchTokens(' ,.() ')).toEqual([]);
  });

  it('ignores anything past 100 characters', () => {
    expect(searchTokens(`${'x'.repeat(100)} tail`)).toEqual(['x'.repeat(100)]);
  });
});

describe('customerMatchClause', () => {
  it('matches a word against every text field', () => {
    expect(customerMatchClause('smith')).toBe(
      'first_name.ilike.%smith%,last_name.ilike.%smith%,email.ilike.%smith%,phone.ilike.%smith%,' +
        'shipping_address_line1.ilike.%smith%,shipping_city.ilike.%smith%'
    );
  });

  it('also matches digits against the digits-only phone', () => {
    expect(customerMatchClause('6136991837')).toContain('phone_digits.ilike.%6136991837%');
    expect(customerMatchClause('699-1837')).toContain('phone_digits.ilike.%6991837%');
  });

  it('does not use the digits column for fewer than three digits', () => {
    expect(customerMatchClause('apt 4')).not.toContain('phone_digits');
    expect(customerMatchClause('12')).not.toContain('phone_digits');
  });
});
