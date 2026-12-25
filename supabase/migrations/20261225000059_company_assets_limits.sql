-- SPDX-License-Identifier: GPL-3.0-only
-- Copyright (c) 2026 Blinds Nisa. All rights reserved.
--
-- Migration 59: limits on the company-assets bucket.
--
-- The bucket (migration 10) is PUBLIC and had no size or type limit of
-- its own; the only checks were in the Worker. These limits make Storage
-- itself refuse anything but a small raster image, so the rule holds even
-- for a write that does not come through the Worker's upload route.
-- Objects already stored are not affected.

update storage.buckets
   set file_size_limit = 2097152,
       allowed_mime_types = array['image/png', 'image/jpeg', 'image/webp']
 where id = 'company-assets';
