// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * PDF generation — order documents (Estimate or Invoice):
 * company header (logo + contact info), document meta (order number,
 * dates), bill-to/ship-to blocks, line items (title + qty + total on
 * one line, attributes indented below), totals with the HST number in
 * small print, and the terms & conditions snapshot.
 *
 * DOCUMENT TYPE: `docType` decides the title and the tail. An
 * 'estimate' (no payments yet) prints exactly as before. An 'invoice'
 * (once at least one payment is recorded) adds a payments list plus an
 * "Amount paid" / "Balance due" block after the totals.
 *
 * CUSTOMER LINK: when the caller supplies `viewUrl`, a clickable button
 * is printed between the totals and the terms, pointing at the
 * customer's own order page. On an estimate it reads "Review & confirm
 * online" under a note telling the customer they must confirm online to
 * go ahead; on an invoice it reads "View your order online" (see
 * `customerCta`). It makes the PDF
 * self-sufficient — a customer who kept only the attachment, and staff
 * who downloaded it, can still reach the live page without the email.
 *
 * ENGINE NOTE: built with `pdf-lib` (pure JavaScript). The originally
 * planned @react-pdf/renderer cannot run on Cloudflare Workers — its
 * yoga-layout engine compiles WASM at runtime, which workerd forbids
 * ("Wasm code generation disallowed by embedder"; verified on v3 and
 * v4). pdf-lib needs no WASM, no React, and no nodejs_compat shims,
 * runs identically under workerd and Node (vitest), and cuts the
 * Worker bundle by megabytes. Layout is a simple top-down cursor with
 * word-wrapping and automatic page breaks.
 */

import { PDFDocument, PDFFont, PDFPage, PDFString, StandardFonts, rgb } from 'pdf-lib';
import { displayName } from './customerName';
import { getBlindType } from './blindTypes';
import type { CatalogSlot, PriceBasis } from './blindTypes/base';
import { optionLineAmounts } from './optionBreakdown';
import { originalLineTotal, type Addon } from './lineItemAdjustments';

/** A single recorded payment, printed on invoices. */
export interface PdfPayment {
  amount: number;
  paid_on: string;
  note: string;
}

/** Everything the PDF needs, pre-fetched by the route. */
export interface PdfDocumentData {
  /** 'estimate' (default look) or 'invoice' (adds payments + balance). */
  docType: 'estimate' | 'invoice';
  order: {
    order_number: string;
    /** Optional estimate title (migration 47), printed under the number. */
    title?: string | null;
    order_date: string;
    expiry_date: string;
    subtotal: number;
    discount_amount: number;
    taxable_amount: number;
    tax_amount: number;
    total: number;
    /** Sum of all recorded payments (0 for an estimate). */
    amount_paid: number;
    /** total − amount_paid. */
    balance: number;
  };
  /** Recorded payments, oldest-first (empty for an estimate). */
  payments: PdfPayment[];
  line_items: Array<{
    item_type: string;
    room_name: string | null;
    blinds_type: string | null;
    panels: number[] | null;
    height_cm: number | null;
    material_name: string | null;
    cassette_name: string | null;
    bottom_rail_name: string | null;
    control_name: string | null;
    /** Rod/track slot; null for a type with none scoped to it. */
    installation_name?: string | null;
    /**
     * Snapshotted hardware ids, rates and price bases — the inputs
     * `optionLineAmounts` needs to print what each option added to the
     * line. Optional and nullable because warranty and receipt payloads
     * are assembled elsewhere in the codebase: an older assembled object
     * simply prints its option names with no figures beside them.
     */
    cassette_id?: string | null;
    cassette_price_per_m?: number | string | null;
    cassette_price_basis?: PriceBasis | null;
    bottom_rail_id?: string | null;
    bottom_rail_price_per_m?: number | string | null;
    bottom_rail_price_basis?: PriceBasis | null;
    control_id?: string | null;
    control_price_per_item?: number | string | null;
    control_price_basis?: PriceBasis | null;
    installation_id?: string | null;
    installation_price_per_item?: number | string | null;
    installation_price_basis?: PriceBasis | null;
    color?: string | null;
    description: string | null;
    note?: string | null;
    /**
     * Per-blind-type inputs, rendered through that type's own
     * `describeAttributes`. Optional and nullable here — unlike on
     * `LineItem`, where it is required — because warranty and receipt
     * payloads are assembled elsewhere in the codebase and an older
     * assembled object must never break document generation.
     */
    attributes?: Record<string, string | number | boolean> | null;
    /**
     * Headline for a flat item. Optional and nullable for the same reason
     * `attributes` is — warranty and receipt payloads are assembled
     * elsewhere, and an older assembled object must never break document
     * generation. Every reader falls back to `description`.
     */
    title?: string | null;
    /** Consultant-added extras, each printed with its own price. */
    addons?: Array<{ label: string; price: number }> | null;
    /**
     * The calculated unit price this item's charged price replaced, or
     * null/absent when nothing was overridden. Present only when the
     * consultant chose to show it: the CALLER strips it otherwise, so a
     * hidden original never reaches the document at all.
     */
    base_unit_price?: number | null;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>;
  customer: {
    first_name: string;
    last_name: string;
    email: string;
    phone: string;
    shipping_address_line1: string;
    shipping_address_line2: string;
    shipping_city: string;
    shipping_province: string;
    shipping_postal_code: string;
    billing_same_as_shipping: boolean;
    billing_address_line1: string;
    billing_address_line2: string;
    billing_city: string;
    billing_province: string;
    billing_postal_code: string;
  };
  company: {
    company_name: string;
    logo_url: string | null;
    email: string;
    phone: string;
    address: string;
    hst_number: string;
  };
  /** T&C text to print (the snapshot for sent estimates) */
  terms: string;
  /** Pre-fetched logo bytes, or null to omit the logo */
  logo: Uint8Array | null;
  /**
   * Absolute URL of the customer's own order page
   * (`APP_URL/customer/:public_token`). When present the document prints
   * a clickable "View your order online" button under the totals, so a
   * customer who has only the PDF can still reach the same page the
   * estimate/invoice email links to. Null/omitted (an order with no
   * public token) simply drops the button.
   */
  viewUrl?: string | null;
}

/* ── Page + palette constants (US Letter, 40pt margins) ─────────── */
/*
 * The constants, the `Cursor` class and the `money` / `drawRight` /
 * `addressLines` helpers below are exported as this app's shared PDF
 * toolkit. `warrantyPdf.ts` builds the warranty certificate on exactly
 * these primitives so the two documents share a page geometry and a
 * palette and read as siblings. They are exported in place rather than
 * extracted into a separate module because moving logic between modules
 * is out of scope for the feature that needed them (AI_GUIDELINES §6/§7);
 * nothing here changed behaviour.
 */
export const PAGE_W = 612;
export const PAGE_H = 792;
export const MARGIN = 40;
export const CONTENT_W = PAGE_W - MARGIN * 2;

export const INK = rgb(0.13, 0.145, 0.16); // #212529
export const MUTED = rgb(0.53, 0.56, 0.59); // #868e96
export const SOFT = rgb(0.29, 0.31, 0.34); // #495057
export const LINE = rgb(0.87, 0.89, 0.9); // #dee2e6
/**
 * Primary-action blue — the web app's `--color-brand-600` (#2563eb), the
 * fill behind every primary button ("Send", "Save"). Used here so a
 * call-to-action printed on a document reads as the same affordance the
 * customer clicks in the app. Keep the two in sync if the token moves.
 */
export const BRAND = rgb(0.145, 0.388, 0.922); // #2563eb

/** Formats money for print, e.g. `$1,234.50`, as the customer page does. */
export function money(n: number): string {
  return `$${n.toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Builds one address block's lines, skipping empties. */
export function addressLines(a: {
  line1: string;
  line2: string;
  city: string;
  province: string;
  postal: string;
}): string[] {
  return [a.line1, a.line2, [a.city, a.province, a.postal].filter(Boolean).join(', ')].filter(
    Boolean
  );
}

/**
 * Human title + indented attribute lines for one line item.
 *
 * Blind rows get a "Room — Type" title and the attribute lines in a
 * fixed print order: Panels, Material, Color, Cassette, Bottom rail,
 * Control, Note. Any attribute that is missing — including a color
 * that is empty or only whitespace — is dropped rather than printed
 * blank, so the block never shows a dangling label. Non-blind rows
 * (presets, custom lines) print their description alone with no
 * attributes.
 *
 * The four hardware options additionally carry what they added to this
 * LINE (`optionLineAmounts`, i.e. the leg × quantity), so the reader can
 * account for the line total rather than take it on trust. An option
 * costing nothing prints its name alone — and Material, Color and the
 * blind type's own attributes never carry a figure (see
 * `lib/optionBreakdown.ts` for why).
 *
 * Exported for unit tests, which assert the attribute order and the
 * omission rules without having to parse rendered PDF bytes.
 */
export function itemContent(li: PdfDocumentData['line_items'][number]): {
  title: string;
  attrs: string[];
} {
  // Add-ons print last on BOTH kinds of item, after the specification and
  // after the free-text note, so a reader meets the thing being bought
  // before the extras attached to it.
  const addonLines = (li.addons ?? []).map((a) => `${a.label} — ${money(a.price)}`);
  if (li.item_type === 'blind') {
    const title = [li.room_name || 'Blind', li.blinds_type].filter(Boolean).join(' — ');
    // What each hardware choice added to THIS line, so a reader can see
    // where the line total came from instead of taking one figure on
    // trust. An option that added nothing prints its name alone: "$0.00"
    // beside a choice says nothing the missing figure does not.
    const amounts = optionLineAmounts(li);
    const priced = (label: string, name: string, slot: CatalogSlot): string => {
      const amount = amounts[slot];
      return amount ? `${label}: ${name} — ${money(amount)}` : `${label}: ${name}`;
    };
    const attrs = [
      li.panels?.length
        ? `Panels: ${li.panels.join(' + ')} cm (total ${li.panels.reduce((a, b) => a + b, 0)} cm) x H ${li.height_cm} cm`
        : null,
      li.material_name ? `Material: ${li.material_name}` : null,
      li.color?.trim() ? `Color: ${li.color.trim()}` : null,
      li.cassette_name ? priced('Cassette', li.cassette_name, 'cassette') : null,
      li.bottom_rail_name ? priced('Bottom rail', li.bottom_rail_name, 'bottom_rail') : null,
      li.control_name ? priced('Control', li.control_name, 'control') : null,
      li.installation_name ? priced('Installation', li.installation_name, 'installation') : null,
      // The blind type's own inputs, formatted by the type itself so the
      // PDF, the manufacturer copy and the customer page cannot disagree
      // about labels. Positioned with the other SPECIFICATION lines; the
      // free-text note stays last, where readers look for it.
      ...getBlindType(li.blinds_type)
        .describeAttributes(li.attributes ?? {})
        .map((a) => `${a.label}: ${a.value}`),
      li.note?.trim() ? `Note: ${li.note.trim()}` : null,
      ...addonLines,
    ].filter((x): x is string => Boolean(x));
    return { title, attrs };
  }
  // A flat item's title is the heading and its description the detail
  // block beneath it. A row saved before titles existed carries only a
  // description, and promoting that to the heading is what keeps
  // historical documents printing a name instead of "Item".
  const titled = li.title?.trim();
  const body = titled ? (li.description ?? '') : '';
  return {
    title: titled || li.description || 'Item',
    attrs: [
      ...body.split('\n').map((l) => l.trim()).filter(Boolean),
      ...addonLines,
    ],
  };
}

/**
 * Greedy word-wrap: splits `text` into lines that fit `maxWidth` at
 * the given font/size. Overlong single words are hard-broken.
 */
function wrapText(font: PDFFont, text: string, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let current = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        // hard-break words wider than the column
        let chunk = word;
        while (font.widthOfTextAtSize(chunk, size) > maxWidth && chunk.length > 1) {
          let cut = chunk.length - 1;
          while (cut > 1 && font.widthOfTextAtSize(chunk.slice(0, cut), size) > maxWidth) cut--;
          lines.push(chunk.slice(0, cut));
          chunk = chunk.slice(cut);
        }
        current = chunk;
      }
    }
    lines.push(current);
  }
  return lines.length ? lines : [''];
}

/**
 * Top-down layout cursor: tracks the current page and y position,
 * adds pages automatically when content would cross the bottom margin.
 */
export class Cursor {
  page: PDFPage;
  y: number;

  constructor(private doc: PDFDocument) {
    this.page = doc.addPage([PAGE_W, PAGE_H]);
    this.y = PAGE_H - MARGIN;
  }

  /** Ensures `height` points fit on the current page, else adds one. */
  ensure(height: number): void {
    if (this.y - height < MARGIN) {
      this.page = this.doc.addPage([PAGE_W, PAGE_H]);
      this.y = PAGE_H - MARGIN;
    }
  }

  /** Draws one text line at x and advances the cursor. */
  line(
    text: string,
    x: number,
    font: PDFFont,
    size: number,
    color = INK,
    advance = size + 3
  ): void {
    this.ensure(advance);
    this.page.drawText(text, { x, y: this.y - size, size, font, color });
    this.y -= advance;
  }

  /** Draws wrapped text and advances past all lines. */
  wrapped(
    text: string,
    x: number,
    maxWidth: number,
    font: PDFFont,
    size: number,
    color = INK
  ): void {
    for (const l of wrapText(font, text, size, maxWidth)) {
      this.line(l, x, font, size, color);
    }
  }

  /** Horizontal rule across the content width. */
  rule(): void {
    this.ensure(12);
    this.page.drawLine({
      start: { x: MARGIN, y: this.y - 6 },
      end: { x: PAGE_W - MARGIN, y: this.y - 6 },
      thickness: 1,
      color: LINE,
    });
    this.y -= 12;
  }

  /** Extra vertical gap. */
  gap(points: number): void {
    this.ensure(points);
    this.y -= points;
  }
}

/**
 * The title line for the meta block, made safe for the standard
 * Helvetica font (WinAnsi): characters it cannot encode (emoji, CJK) are
 * dropped rather than letting `drawText` throw and fail the whole PDF.
 * Truncated to 48 characters so it never runs into the company block.
 * `null` means print nothing.
 */
export function pdfMetaTitle(title: string | null | undefined): string | null {
  const safe = (title ?? '')
    .replace(/[^\x20-\x7E\u00A0-\u00FF\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026\u20AC]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!safe) return null;
  return safe.length > 48 ? `${safe.slice(0, 47)}…` : safe;
}

/** Right-aligned text at the given baseline-top y. */
export function drawRight(
  page: PDFPage,
  text: string,
  rightX: number,
  yTop: number,
  font: PDFFont,
  size: number,
  color = INK
): void {
  page.drawText(text, {
    x: rightX - font.widthOfTextAtSize(text, size),
    y: yTop - size,
    size,
    font,
    color,
  });
}

/**
 * Width of the right-hand totals column (Subtotal … Balance due). The
 * call-to-action button spans exactly this column so it reads as part of
 * the same right-aligned stack rather than as a floating banner.
 */
export const TOTALS_W = 220;

/**
 * Draws a clickable call-to-action button occupying the totals column —
 * flush right, `TOTALS_W` wide — and advances the cursor past it.
 *
 * The button is a filled `BRAND` rectangle with centered white bold
 * text, covered by a PDF `/Link` annotation carrying a URI action. That
 * annotation, not the drawing, is what makes it clickable; the visible
 * rectangle only tells the reader where to aim.
 *
 * The block is reserved with a single `ensure` before any drawing so the
 * rectangle, its text and its annotation can never be split across a
 * page break — the annotation is attached to `cur.page`, so a mid-block
 * page change would leave the link on the wrong page.
 *
 * Exported as part of this module's shared PDF toolkit (see the note by
 * the page constants) so sibling documents can render an identical CTA.
 *
 * @param doc   the document being built — used to register the annotation
 * @param cur   layout cursor; advanced past the button
 * @param url   absolute destination URL for the link action
 * @param label button text, e.g. "View your order online"
 * @param bold  bold face, used for the button label
 */
export function drawLinkButton(
  doc: PDFDocument,
  cur: Cursor,
  url: string,
  label: string,
  bold: PDFFont
): void {
  const LABEL_SIZE = 11;
  const BTN_H = 30;

  cur.ensure(BTN_H);
  const labelW = bold.widthOfTextAtSize(label, LABEL_SIZE);
  const x = PAGE_W - MARGIN - TOTALS_W;
  const y = cur.y - BTN_H;
  cur.page.drawRectangle({ x, y, width: TOTALS_W, height: BTN_H, color: BRAND });
  cur.page.drawText(label, {
    x: x + Math.max(0, (TOTALS_W - labelW) / 2),
    y: y + (BTN_H - LABEL_SIZE) / 2 + 2,
    size: LABEL_SIZE,
    font: bold,
    color: rgb(1, 1, 1),
  });

  // Border [0,0,0] suppresses the viewer's default link outline, which
  // would otherwise draw a visible box over the filled button.
  const annotation = doc.context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [x, y, x + TOTALS_W, y + BTN_H],
    Border: [0, 0, 0],
    A: { Type: 'Action', S: 'URI', URI: PDFString.of(url) },
  });
  cur.page.node.addAnnot(doc.context.register(annotation));
  cur.y = y;
}

/**
 * Base64-encodes PDF bytes for an email attachment, in 8KB chunks —
 * spreading a multi-hundred-KB document into `String.fromCharCode(...)`
 * in one call overflows the stack.
 *
 * Lives beside the generators because every caller is attaching a
 * document one of them produced, and both the order routes and the
 * warranty issuer need it; a lib module must not reach into a route
 * module to borrow it.
 */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/**
 * Fetches the company logo into bytes for embedding. Returns null on
 * any failure or non-raster format so the PDF renders without a logo
 * instead of erroring.
 */
export async function fetchLogo(logoUrl: string | null): Promise<Uint8Array | null> {
  if (!logoUrl) return null;
  try {
    const res = await fetch(logoUrl);
    if (!res.ok) return null;
    const type = res.headers.get('content-type') ?? '';
    if (!/image\/(png|jpe?g)/.test(type)) return null;
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    return null;
  }
}

/** Copy for the customer-page call-to-action printed under the totals. */
export interface CustomerCta {
  /** Button text. */
  label: string;
  /** Bold note printed above the button, or null for none. */
  instruction: string | null;
}

/**
 * Chooses the customer-page CTA copy for a document type.
 *
 * An ESTIMATE is unconfirmed by definition (`toPdfData` switches to
 * 'invoice' at confirmation), and nothing is ordered until the customer
 * presses "Confirm Estimate" on their page — so the estimate says so
 * outright and its button names the action. Customers who only saw
 * "View your order online" did not realise a confirmation was expected.
 * An INVOICE is already confirmed and keeps the neutral label.
 *
 * Wording mirrors the estimates email (`buildEstimatesEmailHtml`) and the
 * customer page's own button labels; keep the three in sync.
 */
export function customerCta(docType: PdfDocumentData['docType']): CustomerCta {
  return docType === 'estimate'
    ? {
        label: 'Review & confirm online',
        instruction:
          'To go ahead with your order, open your estimate online and press "Confirm Estimate". Your order is not placed until you confirm.',
      }
    : { label: 'View your order online', instruction: null };
}

/**
 * Renders the order document (Estimate or Invoice) and returns its
 * bytes.
 *
 * @throws Error if pdf-lib fails (e.g. corrupt logo bytes are caught
 *         internally and skipped; only structural failures propagate)
 */
export async function buildDocumentPdf(data: PdfDocumentData): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const cur = new Cursor(doc);
  const rightEdge = PAGE_W - MARGIN;

  /* ── Header: logo + company identity (left) vs meta (right) ──── */
  const headerTop = cur.y;
  if (data.logo) {
    try {
      // PNG magic: 0x89 'P' 'N' 'G'
      const isPng = data.logo[0] === 0x89 && data.logo[1] === 0x50;
      const img = isPng ? await doc.embedPng(data.logo) : await doc.embedJpg(data.logo);
      const dims = img.scaleToFit(64, 64);
      cur.page.drawImage(img, {
        x: MARGIN,
        y: cur.y - dims.height,
        width: dims.width,
        height: dims.height,
      });
      cur.y -= dims.height + 6;
    } catch {
      // Corrupt/unsupported image bytes — render without a logo.
    }
  }
  cur.line(data.company.company_name, MARGIN, bold, 16, INK, 20);
  for (const l of [data.company.address, data.company.phone, data.company.email]) {
    if (l) cur.wrapped(l, MARGIN, 280, font, 9, MUTED);
  }

  // Right-hand meta block, anchored to the header top.
  const isInvoice = data.docType === 'invoice';
  let metaY = headerTop;
  drawRight(cur.page, isInvoice ? 'INVOICE' : 'ESTIMATE', rightEdge, metaY, bold, 20);
  metaY -= 24;
  drawRight(cur.page, data.order.order_number, rightEdge, metaY, font, 11);
  metaY -= 15;
  const metaTitle = pdfMetaTitle(data.order.title);
  if (metaTitle) {
    drawRight(cur.page, metaTitle, rightEdge, metaY, font, 9, MUTED);
    metaY -= 12;
  }
  drawRight(cur.page, `Date: ${data.order.order_date}`, rightEdge, metaY, font, 9, MUTED);
  metaY -= 12;
  // Estimates advertise a validity window; invoices don't expire.
  if (!isInvoice) {
    drawRight(cur.page, `Valid until: ${data.order.expiry_date}`, rightEdge, metaY, font, 9, MUTED);
    metaY -= 12;
  }
  cur.y = Math.min(cur.y, metaY);
  cur.gap(12);

  /* ── Bill-to / Ship-to ────────────────────────────────────────── */
  const ship = addressLines({
    line1: data.customer.shipping_address_line1,
    line2: data.customer.shipping_address_line2,
    city: data.customer.shipping_city,
    province: data.customer.shipping_province,
    postal: data.customer.shipping_postal_code,
  });
  const bill = data.customer.billing_same_as_shipping
    ? ship
    : addressLines({
      line1: data.customer.billing_address_line1,
      line2: data.customer.billing_address_line2,
      city: data.customer.billing_city,
      province: data.customer.billing_province,
      postal: data.customer.billing_postal_code,
    });
  const customerName = displayName(data.customer);
  const colX = [MARGIN, MARGIN + CONTENT_W / 2];
  const blockTop = cur.y;
  for (const [i, [title, lines]] of ([['BILL TO', bill], ['SHIP TO', ship]] as const).entries()) {
    let y = blockTop;
    cur.page.drawText(title, { x: colX[i], y: y - 9, size: 9, font: bold, color: MUTED });
    y -= 13;
    cur.page.drawText(customerName, { x: colX[i], y: y - 10, size: 10, font, color: INK });
    y -= 14;
    for (const l of lines) {
      cur.page.drawText(l, { x: colX[i], y: y - 9, size: 9, font, color: MUTED });
      y -= 12;
    }
    if (i === 1 || bill.length >= ship.length) cur.y = Math.min(cur.y, y);
  }
  cur.gap(8);
  cur.rule();

  /* ── Line items: title + qty + total, attributes indented ─────── */
  for (const li of data.line_items) {
    const { title, attrs } = itemContent(li);
    // What this line would have cost at its calculated price. Null unless
    // the consultant both overrode the price AND chose to show it — the
    // caller has already stripped `base_unit_price` otherwise.
    const original = originalLineTotal({
      base_unit_price: li.base_unit_price ?? null,
      quantity: li.quantity,
      addons: (li.addons ?? []) as Addon[],
    });
    cur.ensure(16 + attrs.length * 12 + (original === null ? 0 : 12));
    let rowTop = cur.y;
    if (original !== null) {
      const wasText = money(original);
      const wasWidth = font.widthOfTextAtSize(wasText, 9);
      drawRight(cur.page, wasText, rightEdge, rowTop, font, 9, MUTED);
      // pdf-lib has no strikethrough primitive: the rule is drawn by hand
      // across the text run, at roughly its vertical midpoint.
      cur.page.drawLine({
        start: { x: rightEdge - wasWidth, y: rowTop - 5 },
        end: { x: rightEdge, y: rowTop - 5 },
        thickness: 0.7,
        color: MUTED,
      });
      rowTop -= 12;
    }
    drawRight(cur.page, money(li.line_total), rightEdge, rowTop, bold, 10);
    drawRight(cur.page, `x ${li.quantity}`, rightEdge - 70, rowTop, font, 10, SOFT);
    cur.wrapped(title, MARGIN, CONTENT_W - 130, bold, 10);
    for (const a of attrs) cur.wrapped(a, MARGIN + 12, CONTENT_W - 142, font, 9, SOFT);
    cur.gap(6);
  }

  /* ── Totals box (right-aligned column) ────────────────────────── */
  cur.gap(8);
  const labelX = rightEdge - TOTALS_W;
  const totalsRow = (label: string, value: string, f: PDFFont, size: number, color = INK) => {
    cur.ensure(size + 5);
    cur.page.drawText(label, { x: labelX, y: cur.y - size, size, font: f, color: MUTED });
    drawRight(cur.page, value, rightEdge, cur.y, f, size, color);
    cur.y -= size + 5;
  };
  totalsRow('Subtotal', money(data.order.subtotal), font, 10);
  if (data.order.discount_amount > 0) {
    totalsRow('Discount', `-${money(data.order.discount_amount)}`, font, 10);
    totalsRow('Taxable amount', money(data.order.taxable_amount), font, 10);
  }
  totalsRow('HST 13%', money(data.order.tax_amount), font, 10);
  if (data.company.hst_number) {
    cur.ensure(10);
    cur.page.drawText(`HST# ${data.company.hst_number}`, {
      x: labelX,
      y: cur.y - 7,
      size: 7,
      font,
      color: MUTED,
    });
    cur.y -= 10;
  }
  cur.ensure(20);
  cur.page.drawLine({
    start: { x: labelX, y: cur.y - 2 },
    end: { x: rightEdge, y: cur.y - 2 },
    thickness: 1,
    color: INK,
  });
  cur.y -= 6;
  cur.ensure(16);
  cur.page.drawText('Total', { x: labelX, y: cur.y - 12, size: 12, font: bold, color: INK });
  drawRight(cur.page, money(data.order.total), rightEdge, cur.y, bold, 12);
  cur.y -= 18;

  /* ── Invoice tail: payments + balance due ─────────────────────── */
  if (isInvoice) {
    totalsRow('Amount paid', `-${money(data.order.amount_paid)}`, font, 10);
    cur.ensure(18);
    cur.page.drawText('Balance due', { x: labelX, y: cur.y - 12, size: 12, font: bold, color: INK });
    drawRight(cur.page, money(data.order.balance), rightEdge, cur.y, bold, 12);
    cur.y -= 18;

    if (data.payments.length) {
      cur.gap(10);
      cur.line('Payments received', MARGIN, bold, 9, INK, 13);
      for (const p of data.payments) {
        const label = p.note ? `${p.paid_on} — ${p.note}` : p.paid_on;
        cur.ensure(12);
        cur.page.drawText(label, { x: MARGIN + 12, y: cur.y - 9, size: 9, font, color: SOFT });
        drawRight(cur.page, money(p.amount), rightEdge, cur.y, font, 9, SOFT);
        cur.y -= 12;
      }
    }
  }

  /* ── Customer-page CTA ────────────────────────────────────────── */
  // Placed after the money and before the terms: it lands on the same
  // page as the total, while a long T&C block may spill to page 2.
  if (data.viewUrl) {
    const cta = customerCta(data.docType);
    cur.gap(10);
    if (cta.instruction) {
      // Right-aligned block over the button, same column as the totals.
      // Reserved as a whole so the note never page-breaks away from it.
      const lines = wrapText(bold, cta.instruction, 9, TOTALS_W);
      cur.ensure(lines.length * 12 + 4 + 30);
      for (const l of lines) cur.line(l, PAGE_W - MARGIN - TOTALS_W, bold, 9, INK, 12);
      cur.gap(4);
    }
    drawLinkButton(doc, cur, data.viewUrl, cta.label, bold);
  }

  /* ── Terms & conditions ───────────────────────────────────────── */
  if (data.terms) {
    cur.gap(16);
    cur.line('Terms & Conditions', MARGIN, bold, 9, INK, 13);
    cur.wrapped(data.terms, MARGIN, CONTENT_W, font, 8, SOFT);
  }

  return doc.save();
}
