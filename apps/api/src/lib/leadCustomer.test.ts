// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Pins the lead → customer rules: a new customer gets the whole
 * submission, and an email-matched customer is linked but never written
 * to (an anonymous form must not alter an existing record).
 */

import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { findOrCreateLeadCustomer, formatLeadPhone, newCustomerFromLead } from './leadCustomer';
import { leadInputSchema } from './leadSchema';
import { FORM_PAYLOAD } from './leadFixture';

const lead = leadInputSchema.parse({ ...FORM_PAYLOAD, unit: '4', phone: '613.555.0123' });

describe('formatLeadPhone', () => {
  it('formats any 10-digit shape and leaves anything else alone', () => {
    expect(formatLeadPhone('613.555.0123')).toBe('(613) 555-0123');
    expect(formatLeadPhone('1-613-555-0123')).toBe('(613) 555-0123');
    expect(formatLeadPhone(' 555 ')).toBe('555');
  });
});

describe('newCustomerFromLead', () => {
  it('copies the full submission, billing same as shipping', () => {
    expect(newCustomerFromLead(lead)).toEqual({
      first_name: 'Jane',
      last_name: 'Doe',
      email: 'jane.doe@example.com',
      phone: '(613) 555-0123',
      shipping_address_line1: '12 Elm St',
      shipping_address_line2: '4',
      shipping_city: 'Ottawa',
      shipping_province: 'ON',
      shipping_postal_code: 'K1A 0B1',
      billing_same_as_shipping: true,
    });
  });
});

/**
 * A scripted client for the matcher: `existing` is what the email lookup
 * returns. Every database call is recorded as `table.op`.
 */
function fakeSb(existing: { id: string } | null) {
  const calls: string[] = [];
  const sb = {
    from(table: string) {
      let op = 'select';
      const b: Record<string, unknown> = {};
      for (const m of ['select', 'ilike', 'is', 'order', 'limit', 'eq']) b[m] = () => b;
      b.insert = () => {
        op = 'insert';
        return b;
      };
      b.update = () => {
        op = 'update';
        return b;
      };
      b.single = async () => {
        calls.push(`${table}.${op}`);
        return { data: { id: 'new-customer' }, error: null };
      };
      b.then = (resolve: (v: unknown) => unknown) => {
        calls.push(`${table}.${op}`);
        return Promise.resolve(resolve({ data: existing ? [existing] : [], error: null }));
      };
      return b;
    },
  };
  return { sb: sb as unknown as SupabaseClient, calls };
}

describe('findOrCreateLeadCustomer', () => {
  it('links to a customer with the same email and changes nothing on them', async () => {
    const f = fakeSb({ id: 'c-existing' });
    const result = await findOrCreateLeadCustomer(f.sb, lead);
    expect(result).toEqual({ customerId: 'c-existing', match: 'matched' });
    // An anonymous form submission must never write to an existing record.
    expect(f.calls).toEqual(['customers.select']);
  });

  it('creates a customer when the email is new', async () => {
    const f = fakeSb(null);
    const result = await findOrCreateLeadCustomer(f.sb, lead);
    expect(result).toEqual({ customerId: 'new-customer', match: 'created' });
    expect(f.calls).toEqual(['customers.select', 'customers.insert']);
  });
});
