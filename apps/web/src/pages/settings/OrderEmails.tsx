// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Settings → Order Emails (`/settings/order-emails`): the shop default for
 * every email the app sends. The Worker checks it before each send, so an
 * email that is off stays unsent whatever triggers it. An order can differ,
 * from the Emails section of its page.
 *
 * Not to be confused with Email Rules, which sorts INCOMING mail.
 *
 * A switch saves at once. The whole set is stored together, so every switch
 * is disabled until the last change is saved and read back; two quick taps
 * can then never undo each other.
 */

import toast from 'react-hot-toast';
import EmailSwitchCards from '../../components/EmailSwitchCards';
import PageHeader from '../../components/PageHeader';
import { ListSkeleton } from '../../components/Skeleton';
import { useCompanySettings, useUpdateCompanySettings } from '../../hooks/useSettings';
import { EMAIL_KINDS, isEmailOn, withShopSwitch } from '../../lib/emailSwitches';

export default function OrderEmails() {
  const { data: company, error } = useCompanySettings();
  const update = useUpdateCompanySettings();

  return (
    <div className="min-h-screen bg-surface-muted pb-16">
      <PageHeader eyebrow="Settings" title="Order Emails" backTo="/settings" />
      <div className="page-container flex flex-col gap-4 py-4 md:py-6 lg:py-8 [--page-max:48rem]">
        <p className="text-14px text-text-secondary">
          An email that is off is never sent. If it has its own Send button, that button is refused. Everything else, such
          as booking a visit, still happens without the email. To make an exception for one order, open Emails on its page.
        </p>
        {!company ? (
          error ? <p className="text-danger">{error.message}</p> : <ListSkeleton rows={6} />
        ) : (
          <EmailSwitchCards
            control={(kind) => {
              const on = isEmailOn(kind, company.email_switches);
              return (
                <button
                  type="button"
                  role="switch"
                  aria-checked={on}
                  aria-label={EMAIL_KINDS[kind].label}
                  disabled={update.isPending}
                  onClick={() =>
                    update.mutate(
                      { email_switches: withShopSwitch(company.email_switches, kind, !on) },
                      { onError: (e) => toast.error(e.message) }
                    )
                  }
                  className="flex h-11 items-center gap-2 disabled:opacity-50"
                >
                  <span className="w-6 text-right text-13px font-medium text-text-secondary">{on ? 'On' : 'Off'}</span>
                  <span className={`relative h-7 w-12 rounded-full transition-colors ${on ? 'bg-brand-600' : 'bg-border-input'}`}>
                    <span
                      className={`absolute top-1 h-5 w-5 rounded-full bg-white shadow-sm transition-[left] ${on ? 'left-6' : 'left-1'}`}
                    />
                  </span>
                </button>
              );
            }}
          />
        )}
      </div>
    </div>
  );
}
