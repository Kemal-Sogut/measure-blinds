// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Turns a website lead into a customer: links it to the existing customer
 * whose email matches, or creates a new one. Used only by
 * `routes/leadIntake.ts`, BEFORE the lead row is inserted, so every lead
 * row is born with its `customer_id`.
 *
 * Matching rule (owner decision 2026-11-04, spec D3):
 *   - case-insensitive equality on `customers.email`, among customers that
 *     are not soft-deleted (`deleted_at is null`). A soft-deleted customer
 *     is out of every list and lookup, so a lead must not quietly revive one.
 *   - several matches → the most recently updated one, which is the record
 *     staff are actually working with.
 *   - on a match, the customer is linked and NEVER written to — not even
 *     its blank fields. Anyone can type a stranger's email into the form,
 *     so an anonymous submission must not be able to alter a real record;
 *     the `leads` row keeps what the visitor typed for staff to compare.
 *
 * The response to the visitor never reveals which branch ran: the route
 * answers the same `201` either way, so the form cannot be used to test
 * whether an email address belongs to a customer.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { phoneDigits, type LeadInput } from './leadSchema';

/** Whether the lead created its customer or was linked to an existing one (`leads.customer_match`). */
export type CustomerMatch = 'created' | 'matched';

/** Customer columns a lead writes when it CREATES a customer (a matched one is never written to). */
export type CustomerFields = Partial<{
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
}>;

/** `(613) 555-0123` from any 10-digit input; other shapes are returned trimmed, unchanged. */
export function formatLeadPhone(raw: string): string {
  const d = phoneDigits(raw);
  if (d.length !== 10) return raw.trim();
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}

/**
 * Postal code in `K1A 0B1` form. The schema has already upper-cased and
 * validated it, but accepts it with or without the space, so this
 * normalises the form for storage on both the customer and the lead row.
 */
export function formatPostal(raw: string): string {
  const p = raw.replace(/\s+/g, '');
  return p.length === 6 ? `${p.slice(0, 3)} ${p.slice(3)}` : raw;
}

/** The shipping-address block of a lead, in customer-column form. */
function addressFields(lead: LeadInput): CustomerFields {
  return {
    shipping_address_line1: lead.street,
    shipping_address_line2: lead.unit,
    shipping_city: lead.city,
    shipping_province: lead.province,
    shipping_postal_code: formatPostal(lead.postal_code),
  };
}

/** The full row for a customer created from a lead. Billing follows shipping. */
export function newCustomerFromLead(lead: LeadInput): CustomerFields {
  return {
    first_name: lead.first_name,
    last_name: lead.last_name,
    email: lead.email,
    phone: formatLeadPhone(lead.phone),
    ...addressFields(lead),
    billing_same_as_shipping: true,
  };
}

/** Escapes ILIKE wildcards so an email is matched literally (`_` is legal in addresses). */
function likeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Finds the customer a website lead belongs to, or creates one.
 *
 * Matching is by email only (case-insensitive, live customers, most
 * recently updated first). A MATCHED customer is returned untouched:
 * this runs for an anonymous form submission, and anyone can type a
 * stranger's email address, so nothing typed into the form may be
 * written onto an existing record — not even into its blank fields.
 * Everything the visitor entered is kept on the `leads` row, where staff
 * can compare it with the customer and copy across what is right.
 *
 * @param sb   Service-role Supabase client.
 * @param lead The validated form payload.
 * @returns The customer id and whether it was `matched` or `created`.
 * @throws When the lookup or the insert fails; the route answers 500 and
 *         the form tells the visitor to call. Losing the customer link
 *         silently would be worse than asking the visitor to try again.
 */
export async function findOrCreateLeadCustomer(
  sb: SupabaseClient,
  lead: LeadInput
): Promise<{ customerId: string; match: CustomerMatch }> {
  const { data: matches, error: findError } = await sb
    .from('customers')
    .select('id')
    .ilike('email', likeLiteral(lead.email))
    .is('deleted_at', null)
    .order('updated_at', { ascending: false })
    .limit(1);
  if (findError) throw new Error(`Customer lookup failed: ${findError.message}`);

  const existing = (matches?.[0] ?? null) as { id: string } | null;
  if (existing) return { customerId: existing.id, match: 'matched' };

  const { data: created, error: createError } = await sb
    .from('customers')
    .insert(newCustomerFromLead(lead))
    .select('id')
    .single();
  if (createError || !created) {
    throw new Error(`Customer create failed: ${createError?.message ?? 'no row returned'}`);
  }
  return { customerId: (created as { id: string }).id, match: 'created' };
}
