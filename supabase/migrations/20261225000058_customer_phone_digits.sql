-- SPDX-License-Identifier: GPL-3.0-only
-- Copyright (c) 2026 Blinds Nisa. All rights reserved.
--
-- Migration 58: customers.phone_digits — the phone number as digits only.
--
-- Phones are stored the way they were typed or formatted, e.g.
-- "(613) 699-1837". A search for "6136991837" or "613 699 1837" matched
-- nothing, because no run of those characters appears in the stored text.
-- A GENERATED column keeps a digits-only copy in step with `phone`
-- automatically, so the search (`lib/searchTerms.ts`) can compare digits
-- with digits whatever punctuation either side used. It cannot be written
-- directly, which is the point: there is nothing to keep in sync by hand.

alter table public.customers
  add column phone_digits text generated always as (regexp_replace(phone, '\D', '', 'g')) stored;
