// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Decides what an uploaded file IS from its first bytes, for the company
 * logo upload (`routes/settings.ts`).
 *
 * The upload used to trust the browser's declared type
 * (`file.type.startsWith('image/')`), which the sender chooses, and built
 * the stored file's extension from that same string. `image/svg+xml`
 * passed — and an SVG is markup that can carry script, stored in a PUBLIC
 * bucket and served with an image type. Only the three raster formats a
 * logo is ever exported as are accepted, each recognised by its
 * signature; the content type and extension stored come from the
 * signature, never from the request.
 *
 * Signatures: PNG `89 50 4E 47 0D 0A 1A 0A`; JPEG `FF D8 FF`; WebP
 * `RIFF` at 0 and `WEBP` at 8.
 */

/** A recognised image: the content type to store and the file extension to use. */
export interface SniffedImage {
  mime: 'image/png' | 'image/jpeg' | 'image/webp';
  ext: 'png' | 'jpg' | 'webp';
}

/** True when `bytes` contains `signature` starting at `offset`. */
function hasBytes(bytes: Uint8Array, offset: number, signature: readonly number[]): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((value, i) => bytes[offset + i] === value);
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];

/**
 * @param bytes The file's content (the first 12 bytes are enough).
 * @returns The recognised format, or null when it is none of PNG, JPEG, WebP.
 */
export function sniffImage(bytes: Uint8Array): SniffedImage | null {
  if (hasBytes(bytes, 0, PNG)) return { mime: 'image/png', ext: 'png' };
  if (hasBytes(bytes, 0, JPEG)) return { mime: 'image/jpeg', ext: 'jpg' };
  if (hasBytes(bytes, 0, RIFF) && hasBytes(bytes, 8, WEBP)) return { mime: 'image/webp', ext: 'webp' };
  return null;
}
