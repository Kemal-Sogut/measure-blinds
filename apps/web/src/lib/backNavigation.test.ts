// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** When the header's back chevron follows history rather than its fixed link. */

import { describe, expect, it } from 'vitest';
import { shouldGoBack } from './backNavigation';

const click = (over = {}) => ({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...over });

describe('shouldGoBack', () => {
  it('goes back once the user has moved within the app', () => {
    expect(shouldGoBack(click(), { idx: 1 })).toBe(true);
  });
  it('uses the fixed link when the app was opened on this page', () => {
    expect(shouldGoBack(click(), { idx: 0 })).toBe(false);
    expect(shouldGoBack(click(), null)).toBe(false);
    expect(shouldGoBack(click(), {})).toBe(false);
  });
  it('leaves modified and non-primary clicks to the browser', () => {
    for (const over of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      expect(shouldGoBack(click(over), { idx: 3 })).toBe(false);
    }
  });
});
