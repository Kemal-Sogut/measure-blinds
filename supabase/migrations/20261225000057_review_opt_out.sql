-- SPDX-License-Identifier: GPL-3.0-only
-- Copyright (c) 2026 Blinds Nisa. All rights reserved.
--
-- Migration 57: a customer can switch off review-request emails.
--
-- The post-installation "How do your new blinds look?" email is the one
-- message this app sends that is not about a transaction in progress, and
-- it carried no way to decline it. `review_opt_out_at` is set when the
-- customer follows the link in that email
-- (`POST /public/customer/:token/review-opt-out`); the daily job in
-- `lib/reminders.ts` skips any customer who has it. A timestamp rather
-- than a boolean so there is a record of when they asked. Transactional
-- emails (estimates, receipts, visit times) are not affected.

alter table public.customers
  add column review_opt_out_at timestamptz;
