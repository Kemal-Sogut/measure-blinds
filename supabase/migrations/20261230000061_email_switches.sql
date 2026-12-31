-- SPDX-License-Identifier: GPL-3.0-only
-- Copyright (c) 2026 Blinds Nisa. All rights reserved.
--
-- Migration 61: on/off switches for every email the app can send.
--
-- company_settings.email_switches holds the shop default for each email;
-- orders.email_switches holds one order's exceptions to it. Both are JSON
-- objects of email kind -> true/false. A kind that is missing means "on"
-- for the shop and "follow the shop" for an order, so the empty default
-- changes nothing for existing rows and a kind added later starts on. The
-- list of kinds lives in apps/api/src/lib/emailSwitches.ts, which checks
-- every write; the database only guarantees the value is an object.

alter table public.company_settings
  add column email_switches jsonb not null default '{}'::jsonb
    check (jsonb_typeof(email_switches) = 'object');

alter table public.orders
  add column email_switches jsonb not null default '{}'::jsonb
    check (jsonb_typeof(email_switches) = 'object');

comment on column public.company_settings.email_switches is
  'Shop default per email kind; a missing kind is on. See apps/api/src/lib/emailSwitches.ts.';

comment on column public.orders.email_switches is
  'This order''s exceptions to the shop default; a missing kind follows the shop.';
