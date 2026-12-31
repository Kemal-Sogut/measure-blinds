// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * The list of emails shared by Settings → Order Emails and the Emails
 * section of an order: one card per group, one row per email with its name
 * and when it goes out. The two pages differ only in the control on the
 * right, which they pass in as `control`.
 *
 * With `stack` the control sits under the text until the CARD is 32rem wide
 * (a container query, because the order page's middle column is far narrower
 * than its screen). That is for a wide control, the order's dropdown; a small
 * switch always sits beside the text.
 */

import type { ReactNode } from 'react';
import { Card, CardBody, CardHeader } from './ui';
import { EMAIL_GROUPS, EMAIL_KINDS, type EmailKind } from '../lib/emailSwitches';

export default function EmailSwitchCards({
  perOrderOnly = false,
  stack = false,
  control,
}: {
  /** List only the emails an order can switch; empty groups disappear. */
  perOrderOnly?: boolean;
  /** Put the control under the text while the card is narrow. */
  stack?: boolean;
  /** The row's control. Give it an accessible name with the email's label. */
  control: (kind: EmailKind) => ReactNode;
}) {
  return (
    <>
      {EMAIL_GROUPS.map((group) => {
        const kinds = group.kinds.filter((k) => !perOrderOnly || EMAIL_KINDS[k].perOrder);
        if (kinds.length === 0) return null;
        return (
          <Card key={group.title}>
            <CardHeader title={group.title} subtitle={group.subtitle} />
            <CardBody flush>
              <ul className="@container divide-y divide-border-light">
                {kinds.map((kind) => (
                  <li
                    key={kind}
                    className={`flex gap-3 px-4 py-3 ${stack ? 'flex-col @lg:flex-row @lg:items-center' : 'items-center'}`}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-15px font-semibold text-text-primary">{EMAIL_KINDS[kind].label}</p>
                      <p className="text-13px text-text-muted">{EMAIL_KINDS[kind].when}</p>
                    </div>
                    <div className={stack ? 'w-full @lg:w-52 @lg:shrink-0' : 'shrink-0'}>{control(kind)}</div>
                  </li>
                ))}
              </ul>
            </CardBody>
          </Card>
        );
      })}
    </>
  );
}
