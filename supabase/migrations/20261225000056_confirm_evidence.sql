-- SPDX-License-Identifier: GPL-3.0-only
-- Copyright (c) 2026 Blinds Nisa. All rights reserved.
--
-- Migration 56: what a customer confirmation leaves behind.
--
-- A confirmation is the customer placing a binding order, but all it
-- recorded was `confirmed_at`. If a customer later says they never agreed
-- to the terms, there was nothing to point to. Three nullable columns,
-- written by `POST /public/estimate/:token/confirm` and by nothing else:
--
--   terms_accepted_at     when the customer ticked "I have read and agree
--                         to the Terms & Conditions" (null when the order
--                         carries no terms, or the page predates this)
--   confirmed_ip          the address the confirmation came from
--   confirmed_user_agent  the browser that sent it (first 300 characters)
--
-- An IP address and a user agent are personal information: they exist
-- only as evidence of this one act, are never shown to the customer or
-- returned by a public route, and are cleared whenever the confirmation
-- itself is reversed (the Worker nulls them wherever it nulls
-- `confirmed_at`). A staff-entered confirmation leaves them null.

alter table public.orders
  add column terms_accepted_at timestamptz,
  add column confirmed_ip text,
  add column confirmed_user_agent text;
