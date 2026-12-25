// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/** Tests for recognising an image by its leading bytes. */

import { describe, it, expect } from 'vitest';
import { sniffImage } from './imageSniff';

const bytes = (...values: number[]) => new Uint8Array(values);
const ascii = (text: string) => Array.from(text, (ch) => ch.charCodeAt(0));

describe('sniffImage', () => {
  it('recognises a PNG', () => {
    expect(sniffImage(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0))).toEqual({
      mime: 'image/png',
      ext: 'png',
    });
  });

  it('recognises a JPEG', () => {
    expect(sniffImage(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0))).toEqual({ mime: 'image/jpeg', ext: 'jpg' });
  });

  it('recognises a WebP', () => {
    expect(sniffImage(bytes(...ascii('RIFF'), 1, 2, 3, 4, ...ascii('WEBP')))).toEqual({ mime: 'image/webp', ext: 'webp' });
  });

  it('rejects an SVG, which is markup that can carry script', () => {
    expect(sniffImage(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'))).toBeNull();
  });

  it('rejects HTML, a RIFF file that is not WebP, and a file too short to tell', () => {
    expect(sniffImage(new TextEncoder().encode('<!doctype html><html></html>'))).toBeNull();
    expect(sniffImage(bytes(...ascii('RIFF'), 1, 2, 3, 4, ...ascii('WAVE')))).toBeNull();
    expect(sniffImage(bytes(0x89, 0x50))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });
});
