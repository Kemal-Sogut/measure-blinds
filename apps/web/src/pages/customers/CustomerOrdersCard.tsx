// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * "Estimates and orders" on a customer's record: everything this customer
 * has, newest first, each row opening its order.
 *
 * Every figure is the Worker's (`GET /api/customers/:id/orders`). A failed
 * read says so with a retry instead of showing an empty history.
 */

import { Link } from 'react-router-dom';
import IncompleteBadge from '../../components/IncompleteBadge';
import StatusBadge from '../../components/StatusBadge';
import { Button } from '../../components/ui';
import { useCustomerOrders, type CustomerOrder } from '../../hooks/useCustomers';
import { longDate } from '../../lib/longDate';
import { orderPath } from '../../lib/orderPath';
import type { Customer, OrderStatus } from '../../types';
import { orderBalanceLabel } from '../orders/orderBalance';
import { money } from '../orders/presentationMoney';

/** Statuses nothing is owed on yet, so a balance would only repeat the total. */
const UNCONFIRMED: readonly OrderStatus[] = ['draft', 'sent', 'expired'];

/** The right-hand side of a row: the total and, once confirmed, the balance. */
function RowAmount({ order }: { order: CustomerOrder }) {
  if (order.incomplete_items > 0) return <IncompleteBadge count={order.incomplete_items} />;
  return (
    <span className="shrink-0 text-right">
      <span className="block font-mono text-13px font-semibold text-text-primary">{money(order.total)}</span>
      {!UNCONFIRMED.includes(order.status) && (
        <span className="block text-11px text-text-muted">{orderBalanceLabel(order)}</span>
      )}
    </span>
  );
}

export default function CustomerOrdersCard({ customer }: { customer: Customer }) {
  const { data: orders, isLoading, error, refetch } = useCustomerOrders(customer.id);
  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border-light bg-surface p-4 shadow-md">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-15px font-bold text-text-primary">Estimates and orders</h2>
        <Link
          to={`/orders/new?customer=${customer.id}`}
          className="flex h-11 shrink-0 items-center rounded-md border border-border-input bg-surface px-3 text-13px font-semibold text-text-primary hover:bg-surface-sunken"
        >
          + New Estimate
        </Link>
      </div>
      {isLoading && <p className="text-13px text-text-muted">Loading…</p>}
      {error && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-13px text-danger">Could not load this customer's orders.</p>
          <Button variant="secondary" onClick={() => void refetch()}>
            Try again
          </Button>
        </div>
      )}
      {orders?.length === 0 && <p className="text-13px text-text-muted">No estimates or orders yet.</p>}
      {orders && orders.length > 0 && (
        <ul className="flex flex-col divide-y divide-border-light">
          {orders.map((order) => (
            <li key={order.id}>
              <Link
                to={orderPath({ order_number: order.order_number, customer })}
                className="flex items-center justify-between gap-3 py-2.5 hover:bg-surface-sunken"
              >
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-13px font-semibold text-text-primary">{order.order_number}</span>
                    <StatusBadge status={order.status} />
                  </span>
                  <span className="mt-0.5 block truncate text-13px text-text-muted">
                    {longDate(order.order_date)}
                    {order.title ? ` · ${order.title}` : ''}
                  </span>
                </span>
                <RowAmount order={order} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
