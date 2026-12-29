// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Unit tests for `summarizeChanges`, the grouped "what changed" lines of
 * the updated-estimate email: a big edit must stay a handful of lines, a
 * small one must stay exact, and a real change must never summarize to
 * nothing (the email would then stop saying "updated").
 */

import { describe, it, expect } from 'vitest';
import { summarizeChanges } from './changeSummary';
import type { QuoteChange } from './quoteDiff';

const total: QuoteChange = { kind: 'order_changed', field: 'Total', from: '$4,210.00', to: '$4,580.00' };
const TOTAL_LINE = 'Total: $4,210.00 → $4,580.00';

/** One changed field of the item at position `line`. */
const changed = (
  line: number,
  field: string,
  from = 'a',
  to = 'b',
  item = `Room ${line} — Roller`
): QuoteChange => ({ kind: 'item_changed', item, line, field, from, to });

const order = (field: string, from = 'x', to = 'y'): QuoteChange => ({
  kind: 'order_changed',
  field,
  from,
  to,
});

const range = (n: number) => Array.from({ length: n }, (_, i) => i);

describe('summarizeChanges', () => {
  it('returns [] for no changes', () => {
    expect(summarizeChanges([])).toEqual([]);
  });

  it('collapses the same fabric change on 30 blinds to one line under the total', () => {
    const changes = range(30).flatMap((i) => [
      changed(i, 'Fabric', 'Linen White', 'Blackout Grey'),
      changed(i, 'Line total', '$100.00', '$112.00'),
    ]);
    expect(summarizeChanges([total, ...changes])).toEqual([
      TOTAL_LINE,
      'Fabric changed on 30 items: Linen White → Blackout Grey',
    ]);
  });

  it('counts differing changes by type, width and height together as sizes', () => {
    const changes = [
      changed(0, 'Width', '1', '2'),
      changed(0, 'Height', '1', '2'),
      changed(1, 'Width', '3', '4'),
      changed(2, 'Height', '5', '6'),
      changed(3, 'Control', 'Chain', 'Motor'),
      changed(4, 'Control', 'Cord', 'Motor'),
    ];
    expect(summarizeChanges([total, ...changes])).toEqual([
      TOTAL_LINE,
      'Updated: sizes on 3 items, control on 2 items',
    ]);
  });

  it('counts two blinds with the same room and type as two items', () => {
    const same = 'Bedroom — Roller';
    const changes = [
      changed(0, 'Width', '1', '2', same),
      changed(1, 'Height', '1', '2', same),
      changed(2, 'Width', '1', '3', same),
    ];
    expect(summarizeChanges(changes)).toEqual(['Updated: sizes on 3 items']);
  });

  it('names up to 3 added or removed items, then counts the rest', () => {
    const added = ['Office', 'Bedroom', 'Kitchen', 'Den', 'Hall'].map(
      (r): QuoteChange => ({ kind: 'item_added', item: `${r} — Roller` })
    );
    expect(summarizeChanges([...added, { kind: 'item_removed', item: 'Attic' }])).toEqual([
      'Added 5 items: Office (Roller), Bedroom (Roller), Kitchen (Roller) and 2 more',
      'Removed 1 item: Attic',
    ]);
  });

  it('keeps one or two changes exact', () => {
    expect(
      summarizeChanges([
        total,
        order('Valid until', '2026-11-01', '2026-12-01'),
        changed(0, 'Width', '150 cm', '155 cm', 'Kitchen — Roller'),
        changed(0, 'Line total', '$1.00', '$2.00', 'Kitchen — Roller'),
      ])
    ).toEqual([
      TOTAL_LINE,
      'Valid until 2026-11-01 → 2026-12-01',
      'Kitchen (Roller): Width 150 cm → 155 cm',
    ]);
  });

  it('never quotes long text', () => {
    expect(summarizeChanges([changed(0, 'Note', 'x'.repeat(200), 'short')])).toEqual([
      'Room 0 (Roller): Note updated',
    ]);
    const [line] = summarizeChanges([{ kind: 'item_added', item: 'y'.repeat(300) }]);
    expect(line.length).toBeLessThan(90);
    const [typed] = summarizeChanges([{ kind: 'item_added', item: `${'y'.repeat(300)} — Roller` }]);
    expect(typed).toMatch(/^Added 1 item: y+… \(Roller\)$/);
  });

  it('names the item once when several fields of a single item changed', () => {
    const changes = ['Width', 'Height', 'Fabric', 'Control'].map((f) =>
      changed(0, f, 'a', 'b', 'Kitchen — Roller')
    );
    expect(summarizeChanges(changes)).toEqual(['Kitchen (Roller): sizes, fabric, control updated']);
  });

  it('reports item prices only when the total did not move', () => {
    const prices = [
      changed(0, 'Was price', '$1.00', '$2.00'),
      changed(0, 'Line total', '$1.00', '$2.00'),
      changed(1, 'Line total', '$2.00', '$1.00'),
    ];
    expect(summarizeChanges(prices)).toEqual(['Prices updated on 2 items']);
    expect(summarizeChanges([total, ...prices])).toEqual([TOTAL_LINE]);
  });

  it('shows a discount change in full and folds other order fields into the last line', () => {
    expect(
      summarizeChanges([
        order('Title'),
        order('Valid until'),
        order('Discount', '$0.00', '$50.00'),
        total,
        order('Terms', 'updated', 'updated'),
      ])
    ).toEqual([
      TOTAL_LINE,
      'Discount: $0.00 → $50.00',
      'Updated: title, valid until, terms',
    ]);
  });

  it('keeps the generic change', () => {
    expect(summarizeChanges([order('Other details', '', '')])).toEqual(['Other details updated']);
  });

  it('stays at 7 lines when everything changes on 100 items', () => {
    const fields = [
      'Room', 'Type', 'Width', 'Height', 'Fabric', 'Cassette', 'Bottom rail', 'Control', 'Installation',
      'Colour', 'Title', 'Description', 'Note', 'Qty', 'Options', 'Add-ons', 'Was price', 'Line total',
    ];
    const lines = summarizeChanges([
      ...['Title', 'Valid until', 'Discount', 'Tax rate'].map((f) => order(f)),
      total,
      order('Terms'),
      ...range(100).map((i): QuoteChange => ({ kind: 'item_added', item: `New ${i}` })),
      ...range(100).flatMap((i) => fields.map((f) => changed(i, f))),
      ...range(100).map((i): QuoteChange => ({ kind: 'item_removed', item: `Old ${i}` })),
    ]);
    expect(lines).toHaveLength(7);
    expect(lines[6]).toMatch(/^Also updated: .* and other details$/);
  });
});
