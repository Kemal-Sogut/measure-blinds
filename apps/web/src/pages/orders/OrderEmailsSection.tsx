// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * The Emails section of an order: which emails THIS order may send. Each
 * one follows the shop default (Settings → Order Emails) until staff pick
 * On or Off here, which then wins for this order only.
 *
 * Emails without an order (estimate visits, website leads) are not listed;
 * they have only the shop default.
 *
 * An exception is bold, so the ones that differ from the shop stand out.
 * A choice saves at once, apart from the order editor's own Save, and is
 * allowed at every stage. The whole set is stored together, so every
 * dropdown is disabled until the last change is saved and read back.
 */

import toast from 'react-hot-toast';
import { Link } from 'react-router-dom';
import EmailSwitchCards from '../../components/EmailSwitchCards';
import { inputClass } from '../../components/ui';
import { useUpdateOrderEmails } from '../../hooks/useOrders';
import {
  EMAIL_KINDS,
  isEmailOn,
  orderChoice,
  withOrderChoice,
  type EmailSwitches,
  type OrderChoice,
} from '../../lib/emailSwitches';

export default function OrderEmailsSection({
  orderId,
  switches,
  shop,
}: {
  orderId: string;
  /** The order's stored exceptions. */
  switches: EmailSwitches | undefined;
  /** The shop default, named inside the "follow" option. */
  shop: EmailSwitches | undefined;
}) {
  const update = useUpdateOrderEmails();
  return (
    <>
      <p className="text-14px text-text-secondary">
        Only for this order. Everything follows{' '}
        <Link to="/settings/order-emails" className="font-semibold text-brand-600 underline">
          Settings → Order Emails
        </Link>{' '}
        until you choose On or Off here. Changes save at once.
      </p>
      <EmailSwitchCards
        perOrderOnly
        stack
        control={(kind) => {
          const choice = orderChoice(switches, kind);
          return (
            <select
              aria-label={EMAIL_KINDS[kind].label}
              value={choice}
              disabled={update.isPending}
              onChange={(e) =>
                update.mutate(
                  { id: orderId, email_switches: withOrderChoice(switches, kind, e.target.value as OrderChoice) },
                  { onError: (err) => toast.error(err.message) }
                )
              }
              className={`${inputClass} h-11 disabled:opacity-50 ${choice === 'shop' ? '' : 'font-semibold'}`}
            >
              <option value="shop">Shop default ({isEmailOn(kind, shop) ? 'on' : 'off'})</option>
              <option value="on">On</option>
              <option value="off">Off</option>
            </select>
          );
        }}
      />
    </>
  );
}
