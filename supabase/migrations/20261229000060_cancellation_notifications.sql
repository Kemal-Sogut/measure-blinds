-- SPDX-License-Identifier: GPL-3.0-only
-- Copyright (c) 2026 Blinds Nisa. All rights reserved.

-- ============================================================
-- Migration 60: cancellation requests on the Notifications page.
-- ============================================================
--
-- A customer asking to cancel, or taking that request back, only sent the
-- shop an email. Both now add a row to the Alerts feed, linked to the order
-- like `edit_request` and `order_confirmed`.
--
-- Widens the CHECK only: no row changes. The API that writes these kinds
-- treats a rejected insert as a logged miss, so the order of applying this
-- and deploying the API cannot break a customer's request.

alter table public.notifications drop constraint notifications_kind_check;
alter table public.notifications
  add constraint notifications_kind_check
  check (kind in (
    'edit_request', 'order_confirmed', 'etransfer_received', 'email_received', 'lead_received',
    'cancel_requested', 'cancel_withdrawn'
  ));
