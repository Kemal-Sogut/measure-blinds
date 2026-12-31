// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for the expired estimate's "Ask for a new quote" link. */

import { describe, it, expect } from 'vitest';
import { newQuoteMailto } from './newQuoteMailto';

describe('newQuoteMailto', () => {
  it('names the estimate in the subject and the message', () => {
    const url = new URL(newQuoteMailto('shop@example.com', 'T0408-126'));
    expect(url.protocol).toBe('mailto:');
    expect(url.pathname).toBe('shop@example.com');
    expect(url.searchParams.get('subject')).toBe('New quote for estimate T0408-126');
    expect(url.searchParams.get('body')).toContain('My estimate T0408-126 has expired.');
  });

  it('writes spaces as %20, which mail apps read, not as plus signs', () => {
    expect(newQuoteMailto('shop@example.com', 'T0408-126')).not.toContain('+');
  });
});
