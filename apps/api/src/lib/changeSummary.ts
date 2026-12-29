// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Groups the raw field-by-field changes of `diffQuotes` into the few lines
 * the updated-estimate email shows.
 *
 * One bulk edit (a new fabric on 30 blinds) is 60 raw changes, so listing
 * them, or the first few "and 55 more", tells the customer nothing. Here
 * the total comes first, the same change on many items is one line, and
 * the rest is counted by type. The result is at most
 * 7 lines whatever the size of the edit, while one or two changes stay exact.
 *
 * Pure: it only regroups values `quoteDiff.ts` already formatted. The
 * staff banner does NOT use it; it keeps the detailed `describeChange` list.
 */

import { describeChange, type QuoteChange } from './quoteDiff';

type ItemChange = Extract<QuoteChange, { kind: 'item_changed' }>;
type OrderChange = Extract<QuoteChange, { kind: 'order_changed' }>;

/** Added / removed items named before the rest become "and {n} more". */
const MAX_NAMED_ITEMS = 3;
/** Up to this many detail changes are written out in full instead of grouped. */
const MAX_EXACT_CHANGES = 2;
/** Same-change-on-many-items lines shown; further ones join the "updated" line. */
const MAX_UNIFORM_LINES = 2;
/** Names listed on the closing "updated" line before "and other details". */
const MAX_UPDATED_NAMES = 5;
/** Longest item name printed; free-text descriptions can be a paragraph. */
const MAX_ITEM_NAME = 60;
/** A longer value (notes, option lists) is reported as "updated", not quoted. */
const MAX_VALUE = 80;

/** Fields that only restate money; the order total normally covers them. */
const PRICE_FIELDS = new Set(['Was price', 'Line total']);
/** Width and height are one thing to a customer: the size. */
const SIZE_FIELDS = new Set(['Width', 'Height']);

/** `1 item`, `3 items`. */
function itemCount(n: number): string {
  return `${n} ${n === 1 ? 'item' : 'items'}`;
}

/** How many distinct items a set of changes touches (by position, not by name). */
function countLines(changes: ItemChange[]): number {
  return new Set(changes.map((c) => c.line)).size;
}

/** Cuts text to {@link MAX_ITEM_NAME} characters, ending in `…` when cut. */
function clip(text: string): string {
  return text.length > MAX_ITEM_NAME ? `${text.slice(0, MAX_ITEM_NAME - 1).trimEnd()}…` : text;
}

/**
 * Turns an `itemLabel` ("Office — Roller") into the email's
 * "Office (Roller)". Name and type are clipped separately, so a long
 * room name never hides the blind type.
 */
function itemName(label: string): string {
  const at = label.lastIndexOf(' — ');
  return at > 0 ? `${clip(label.slice(0, at))} (${clip(label.slice(at + 3))})` : clip(label);
}

/** True when both values are short enough to print in the email. */
function isQuotable(c: { from: string; to: string }): boolean {
  return c.from.length <= MAX_VALUE && c.to.length <= MAX_VALUE;
}

/** One change written out in full, with long values reported as "updated". */
function exactLine(c: ItemChange | OrderChange): string {
  const short = isQuotable(c);
  if (c.kind === 'order_changed') return short ? describeChange(c) : `${c.field} updated`;
  return short
    ? describeChange({ ...c, item: itemName(c.item) })
    : `${itemName(c.item)}: ${c.field} updated`;
}

/** `Added 5 items: A, B, C and 2 more`, or nothing when there are none. */
function namedItemsLine(verb: 'Added' | 'Removed', items: string[]): string[] {
  if (items.length === 0) return [];
  const names = items.slice(0, MAX_NAMED_ITEMS).map(itemName).join(', ');
  const more = items.length - MAX_NAMED_ITEMS;
  return [`${verb} ${itemCount(items.length)}: ${names}${more > 0 ? ` and ${more} more` : ''}`];
}

/** Item changes grouped by what changed (`sizes`, `fabric`…), most items first. */
function groupByField(changes: ItemChange[]): { name: string; count: number; changes: ItemChange[] }[] {
  const groups = new Map<string, ItemChange[]>();
  for (const c of changes) {
    const name = SIZE_FIELDS.has(c.field) ? 'sizes' : c.field.toLowerCase();
    groups.set(name, [...(groups.get(name) ?? []), c]);
  }
  return [...groups]
    .map(([name, list]) => ({ name, count: countLines(list), changes: list }))
    .sort((a, b) => b.count - a.count);
}

/** True when a group is one identical, printable change made to several items. */
function isUniform(group: { name: string; count: number; changes: ItemChange[] }): boolean {
  const [first] = group.changes;
  return (
    group.name !== 'sizes' &&
    group.count > 1 &&
    isQuotable(first) &&
    group.changes.every((c) => c.from === first.from && c.to === first.to)
  );
}

/**
 * The grouped lines for item and order-level details, i.e. everything
 * except money and added/removed items.
 *
 * @param follows True when an added/removed line precedes these, which
 *   turns the closing "Updated:" into "Also updated:".
 */
function detailLines(items: ItemChange[], orders: OrderChange[], follows: boolean): string[] {
  if (items.length + orders.length <= MAX_EXACT_CHANGES) return [...orders, ...items].map(exactLine);

  const groups = groupByField(items);
  if (orders.length === 0 && countLines(items) === 1) {
    return [`${itemName(items[0].item)}: ${joinNames(groups.map((g) => g.name))} updated`];
  }

  const uniform = groups.filter(isUniform).slice(0, MAX_UNIFORM_LINES);
  const lines = uniform.map((g) => {
    const [{ field, from, to }] = g.changes;
    return `${field} changed on ${itemCount(g.count)}: ${from} → ${to}`;
  });
  const rest = [
    ...orders.map((c) => c.field.toLowerCase()),
    ...groups.filter((g) => !uniform.includes(g)).map((g) => `${g.name} on ${itemCount(g.count)}`),
  ];
  if (rest.length > 0) {
    lines.push(`${follows || lines.length > 0 ? 'Also updated' : 'Updated'}: ${joinNames(rest)}`);
  }
  return lines;
}

/** Joins names with commas, ending in "and other details" past the limit. */
function joinNames(names: string[]): string {
  const shown = names.slice(0, MAX_UPDATED_NAMES).join(', ');
  return names.length > MAX_UPDATED_NAMES ? `${shown} and other details` : shown;
}

/**
 * Summarizes an estimate's changes for the customer email.
 *
 * Order of the lines: total, discount, added items, removed items, the
 * details (exact when there are one or two, grouped otherwise), and item
 * prices only when they moved without moving the total.
 *
 * The lines are PLAIN TEXT carrying customer-entered names, so the
 * template must `escapeHtml` each one.
 *
 * @param changes `diffQuotes` output for one estimate.
 * @returns At most 7 lines; `[]` only when `changes` is empty, which
 *   `isUpdateEmail` relies on to word the email as an update.
 */
export function summarizeChanges(changes: QuoteChange[]): string[] {
  const orders = changes.filter((c): c is OrderChange => c.kind === 'order_changed');
  const items = changes.filter((c): c is ItemChange => c.kind === 'item_changed');
  const named = (kind: 'item_added' | 'item_removed') =>
    changes.filter((c) => c.kind === kind).map((c) => (c as { item: string }).item);

  const money = ['Total', 'Discount'].flatMap((field) =>
    orders.filter((c) => c.field === field).map((c) => `${field}: ${c.from} → ${c.to}`)
  );
  const addedRemoved = [
    ...namedItemsLine('Added', named('item_added')),
    ...namedItemsLine('Removed', named('item_removed')),
  ];
  const details = detailLines(
    items.filter((c) => !PRICE_FIELDS.has(c.field)),
    orders.filter((c) => c.field !== 'Total' && c.field !== 'Discount'),
    addedRemoved.length > 0
  );
  const repriced = countLines(items.filter((c) => PRICE_FIELDS.has(c.field)));
  const totalMoved = orders.some((c) => c.field === 'Total');
  const prices = repriced > 0 && !totalMoved ? [`Prices updated on ${itemCount(repriced)}`] : [];

  return [...money, ...addedRemoved, ...details, ...prices];
}
