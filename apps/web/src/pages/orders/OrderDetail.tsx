// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Blinds Nisa. All rights reserved.

/**
 * Order detail/editor — the most complex screen in the app.
 *
 * While an order is draft/sent it behaves as an estimate editor:
 * customer, dates, line items with live pricing, discount, totals, and
 * a Send Estimates / Save / PDF action set. The editor stays
 * live at every later stage too — customer, dates, and line items can
 * always be changed and saved; the Worker recalculates totals on every
 * save regardless of status.
 *
 * Once confirmed the order also grows a Payments panel (balance = total
 * − payments). Payments can be applied at ANY post-confirmation stage,
 * and "Record Payment" lives in that panel's body rather than in the
 * stage action set — the button sits with the ledger it changes. Each
 * payment row also carries a Send Receipt icon action that opens a
 * confirmation sheet (recipient, amount/date, optional message) and
 * emails the customer a branded receipt; once sent the row shows a
 * muted "✓ Receipt sent" marker and the action becomes Resend receipt.
 *
 * Layout (2026-09): three columns from `xl` up, one below.
 *   - Left: `OrderSectionRail` — Send / Download / Customer View on top,
 *     the section list (Order Details, Items, Payments, Appointments,
 *     Manufacturer, Logs) in the middle, Duplicate / Delete at the
 *     bottom. Collapsible to icons. Below xl the sections become a
 *     sticky tab strip (`OrderSectionTabs`) and the document actions
 *     move to the header's `OrderActionsMenu`.
 *   - Middle: the ONE selected section (`?view=`, see `orderSections.ts`)
 *     with every button that belongs to it. Editor state stays in this
 *     component, so switching sections never loses unsaved edits.
 *   - Right: the pricing panel — per-item live prices, discount, totals
 *     and the green Save. Collapsible to a strip that keeps the total and
 *     Save. Below xl, Save and the running total sit in the fixed bottom
 *     bar, which slides away while the keyboard is up (`useKeyboardOpen`)
 *     and publishes its height as `--action-bar-h` for bottom padding.
 *
 * Stage changes — confirming, reversing a confirmation, marking ready —
 * happen only on the Progress timeline in Order Details (a Confirm
 * button used to sit where Save now does and was pressed as if it were
 * Save). Propose Installation and Mark Installed live in the
 * Installation card (Appointments section); Cut Sheet and Labels live in
 * the Manufacturer section.
 * EVERY stage offers a Present to Customer action, which saves and then
 * navigates in the same tab to `/orders/:id/present` — the app's one
 * read-only order view. It is filterable and per-option for the customer
 * conversation, and carries notes, unit prices, add-ons and the balance
 * for the consultant's own read; a switch on its title row reveals or
 * hides what each individual choice cost. It replaced a separate Order
 * Overview page in 2026-08.
 *
 * Phone layout note: the line-item rows break onto two lines below `sm`
 * (identity above, price + row actions below). On one line the row's
 * fixed-width parts alone exceeded a phone's width, and since the page
 * root is `overflow-x-clip`, the edit/duplicate/delete buttons were not
 * merely cramped — they were unreachable.
 *
 * The Appointments section shows the Installation panel for
 * ready/installed orders (`InstallationSection`: the scheduled window,
 * the customer's response, change / staff-confirm / delete) above every
 * visit booked for the customer (`CustomerAppointmentsCard`).
 *
 * The generated PDF is an Estimate until the first payment is recorded,
 * after which it is an Invoice.
 *
 * Email invariant: the Send action (section rail / header menu) is the ONLY control that
 * emails the customer. On an estimate it saves, then opens the multi-estimate
 * picker (`SendEstimatesDialog`) that emails one customer link; on a confirmed
 * order it sends the invoice. It is hidden for an `expired` estimate. The
 * Progress timeline's advance arrows are bookkeeping only — advancing to
 * "Sent" calls the status-only `mark-sent` route and emails nobody.
 *
 * All client-side money is a live preview from lib/pricing +
 * lib/totals; the Worker recomputes authoritatively on save.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useOrderRouteId } from './orderRouteId';
import { POSSIBLE_DUPLICATE_CODE, duplicatePaymentConfirm } from './paymentDuplicate';
import toast from 'react-hot-toast';
import { ApiError } from '../../lib/api';
import { useConfirm } from '../../components/ui';
import { format } from 'date-fns';
import PageHeader, { PAGE_CONTAINER } from '../../components/PageHeader';
import DatePicker from '../../components/DatePicker';
import StatusBadge from '../../components/StatusBadge';
import CustomerCreateModal from '../../components/CustomerCreateModal';
import CustomerEditModal from '../../components/CustomerEditModal';
import CopyLinkField from '../../components/CopyLinkField';
import SendEstimatesDialog from '../estimates/SendEstimatesDialog';
import { CustomerCard, OrderDatesCard } from './OrderHeaderCards';
import OrderTitleCard from './OrderTitleCard';
import { orderPath } from '../../lib/orderPath';
import { expiryFromPreset, presetFromDates, type ExpiryPresetId } from '../../lib/expiryTerms';
import type { CardAccent } from '../../components/ui';
import { calculateTotals } from '../../lib/totals';
import {
  useOrder,
  useCreateOrder,
  useUpdateOrder,
  useSendInvoice,
  useResolveCancelRequest,
  useSetOrderStatus,
  useDeleteOrder,
  useDuplicateOrder,
  useRecordPayment,
  useSendReceipt,
  useSendWarranty,
  useDeletePayment,
  useUnmatchedEtransfers,
  useDismissEtransfer,
  useOrderEditRequests,
  useResolveEditRequest,
  useOrderPublicToken,
  useDismissPriceNotice,
  useRevisionSource,
  downloadOrderPdf,
  downloadWarrantyPdf,
  type PendingEtransfer,
} from '../../hooks/useOrders';
import { useCustomer, useCustomerSearch } from '../../hooks/useCustomers';
import { useOrderAppointment } from '../../hooks/useCalendar';
import { displayName } from '../../lib/customerName';
import { useKeyboardOpen } from '../../hooks/useKeyboardOpen';
import { useLeaveGuard } from '../../hooks/useLeaveGuard';
import {
  useBlindTypeDefaults,
  useCatalogList,
  useCompanySettings,
} from '../../hooks/useSettings';
import InstallationSection from './InstallationSection';
import {
  BlindEditForm,
  FlatEditForm,
  BulkEditForm,
} from './LineItemEditor';
import LineItemList from './LineItemList';
import { lineItemName } from './lineItemName';
import DeleteItemsDialog from './DeleteItemsDialog';
import { arrayMove } from '@dnd-kit/sortable';
import {
  blindDraftPrice,
  bulkEditSelection,
  flatDraftPrice,
  newBlindDraft,
  pruneSelection,
  NO_ADJUSTMENTS,
  type BlindDraft,
  type BlindDraftDefaults,
  type FlatDraft,
  type ItemDraft,
  type Catalogs,
  type QuotedPriceChange,
  draftMissingFields,
  firstIncompleteDraftMessage,
} from './lineItemDrafts';
import {
  applyServerFields,
  draftsFromLineItems,
  finiteOrNull,
  serverFieldsByUid,
} from './lineItemHydration';
import RestoreDraftDialog from './RestoreDraftDialog';
import { stageMovePrompt, transfersReturnedFrom, visitRemovedByMove } from './stageMove';
import ReturnedTransfersCard from './ReturnedTransfersCard';
import { clearDraft, loadDraft, saveDraft, type StoredOrderDraft } from './orderDraftStore';
import { canRestoreRevision, draftsFromRevision } from './restoreRevision';
import { PriceUpdateNotice } from './PriceUpdateNotice';
import { RevisionBanner } from './RevisionBannerCard';
import { canSendUpdate } from './revisionBanner';
import { holdsPriceLock, isConfirmedStatus } from '../../lib/orderStatus';
import { MaterialUsageDialog, MaterialUsageTrigger } from './MaterialUsageDialog';
import { summarizeMaterialUsage } from './materialUsage';
import { applyBulkPatch, type BulkEditState } from './lineItemBulk';
import { buildOrderPayload, toIso, withExpectedVersion } from './orderPayload';
import BulkAddSheet from './BulkAddSheet';
import EditRequestsCard from './EditRequestsCard';
import OrderActivityLog from './OrderActivityLog';
import CustomerAppointmentsCard from './CustomerAppointmentsCard';
import OrderActionsMenu from './OrderActionsMenu';
import {
  OrderSectionRail,
  OrderSectionTabs,
  type OrderNavAction,
  type OrderSectionBadge,
} from './OrderSectionNav';
import {
  ORDER_SECTIONS,
  ORDER_SECTION_PARAM,
  PANEL_STORAGE_KEYS,
  resolveOrderSection,
  type OrderSectionId,
} from './orderSections';
import { useCollapsedPanel } from './useCollapsedPanel';
import { nextKey } from './draftKeys';
import CustomerViewedEye from './CustomerViewedEye';
import type { Customer, Order, OrderStatus, Material, CassetteOption, BottomRailOption, ControlOption, PleatType, InstallationOption, BlindType, PresetLineItem, DiscountType, Payment, OrderRevisionSummary } from '../../types';

/**
 * Panel treatment shared by this screen's hand-rolled bottom sheets.
 *
 * Height is capped in `dvh`, not `vh`: iOS Safari resolves `vh` against
 * the LARGE viewport (URL toolbar hidden), so a `90vh` sheet is taller
 * than what is actually on screen and its footer buttons end up behind
 * the toolbar — which is what made these sheets look "too big", with
 * their edges off-screen. `dvh` tracks the toolbar as it collapses.
 * The bottom padding carries the home-indicator inset, and
 * `overscroll-contain` stops a flick at the end of a sheet from
 * scrolling the page underneath it.
 *
 * Callers append their own `lg:max-w-*`. These sheets predate the shared
 * `ui/Modal` and are deliberately NOT migrated onto it here — that is a
 * refactor; this only makes them fit a phone.
 */
const SHEET_PANEL =
  'max-h-[92dvh] w-full overflow-y-auto overscroll-contain rounded-t-2xl bg-surface p-4 ' +
  'pb-[max(1rem,env(safe-area-inset-bottom))] lg:max-h-[85vh] lg:rounded-2xl lg:pb-4';

/**
 * Overlay for the customer picker. On phone/tablet it anchors the panel 25%
 * down from the top instead of the bottom: the search field then sits around
 * the middle of the screen with its results directly underneath, so the
 * on-screen keyboard can't cover the (often single) match. Desktop keeps the
 * usual centered dialog.
 */
const CUSTOMER_SHEET_OVERLAY =
  'fixed inset-0 z-40 flex items-start justify-center bg-black/40 pt-[25dvh] ' +
  'lg:items-center lg:pt-0';

/** Panel for the customer picker — fully rounded and fits the space below the 25% offset. */
const CUSTOMER_SHEET_PANEL =
  'max-h-[calc(75dvh-1rem)] w-full overflow-y-auto overscroll-contain rounded-2xl bg-surface p-4 ' +
  'pb-[max(1rem,env(safe-area-inset-bottom))] lg:max-h-[85vh] lg:max-w-md lg:pb-4';

/** Icon-badge tint + ink per accent, mirroring `ui/Card`'s CardHeader. */
const SECTION_ACCENTS: Record<CardAccent, string> = {
  brand: 'bg-info-tint text-info',
  success: 'bg-success-tint text-success',
  warning: 'bg-warning-tint text-warning',
  danger: 'bg-danger-tint text-danger',
  scheduled: 'bg-scheduled-tint text-scheduled',
  neutral: 'bg-surface-sunken text-text-secondary',
};

/**
 * Hued icon badge for this screen's section headings.
 *
 * The sections here are hand-rolled `<section>` wrappers rather than the
 * `ui/Card` composition, because converting them would mean
 * restructuring the most complex screen in the app — a refactor the
 * redesign does not authorize. This reproduces CardHeader's badge alone
 * so the headings still read in the same semantic language as every
 * other card in the app.
 *
 * @param accent Semantic hue; must match what the section means
 *   elsewhere (warning for money owed, scheduled for installation).
 * @param d Space-`M`-separated SVG path data, split the same way the
 *   nav components split theirs.
 */
function SectionIcon({ accent, d }: { accent: CardAccent; d: string }) {
  return (
    <span
      aria-hidden="true"
      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md ${SECTION_ACCENTS[accent]}`}
    >
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none">
        {d.split(' M').map((seg, i) => (
          <path
            key={i}
            d={(i === 0 ? '' : 'M') + seg}
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}
      </svg>
    </span>
  );
}

/** Parses YYYY-MM-DD as a local Date (no UTC shift). */
function fromIso(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/**
 * Why Send is refused on an estimate whose expiry date has passed. Kept
 * word-for-word from the per-order `POST /orders/:id/send` route this
 * feature replaced: it named the one field that unblocks the send, and
 * nothing about the multi-estimate picker makes that advice less true.
 */
const EXPIRED_ESTIMATE_SEND_MESSAGE =
  'This estimate has expired — update the expiry date first.';

/** Short label for a draft in the live-pricing rail. */
function draftLabel(it: ItemDraft, index: number): string {
  if (it.item_type === 'blind') {
    return [it.room_name || `Blind ${index + 1}`, it.blinds_type].filter(Boolean).join(' — ');
  }
  return it.description || `Item ${index + 1}`;
}

/**
 * How the order's grand total has moved since the estimate was last
 * SENT, or null when it has not moved — or when no send has stamped
 * `orders.quoted_total` (migration 48).
 *
 * Compared against the LIVE total the editor is showing, unsaved edits
 * included, so the notice appears as the change is made rather than one
 * save later. Deliberately not a sum of the per-item notices: a discount,
 * tax, add-ons, quantity and hidden items all sit between a line's base
 * price and this figure.
 *
 * The status guard is belt-and-braces — a draft's stamp is cleared when
 * it is released — but it keeps a stale figure from ever being quoted
 * back at the consultant on an order nobody has been sent.
 */
function orderTotalChange(order: Order | undefined, liveTotal: number): QuotedPriceChange | null {
  if (!order || order.quoted_total === null || !holdsPriceLock(order.status)) return null;
  const quoted = finiteOrNull(order.quoted_total);
  if (quoted === null) return null;
  const from = Math.round(quoted * 100) / 100;
  if (from === liveTotal) return null;
  // Dismissed at exactly this total, so staff have seen it. A further
  // move is a figure nobody has acknowledged, and speaks up again.
  const acked = finiteOrNull(order.quoted_notice_ack_total);
  return acked !== null && Math.round(acked * 100) / 100 === liveTotal
    ? null
    : { from, to: liveTotal };
}

/** Whether two price changes name the same move; both absent counts as equal. */
function sameChange(a: QuotedPriceChange | null, b: QuotedPriceChange | null): boolean {
  if (a === null || b === null) return a === b;
  return a.from === b.from && a.to === b.to;
}

const POST_CONFIRM = ['awaiting_payment', 'in_progress', 'ready', 'installed'] as const;

/** Linear lifecycle stages shown in the progress timeline. */
const STAGES: { key: OrderStatus; label: string }[] = [
  { key: 'draft', label: 'Draft' },
  { key: 'sent', label: 'Sent' },
  { key: 'awaiting_payment', label: 'Awaiting Payment' },
  { key: 'in_progress', label: 'In Progress' },
  { key: 'ready', label: 'Ready' },
  { key: 'installed', label: 'Installed' },
];

/** 16px action-button icon; paths inherit the button's text colour. */
function ActionIcon({ children }: { children: ReactNode }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      {children}
    </svg>
  );
}

/** Named icons, one per action, reused across the action panel. */
const ICONS = {
  save: (
    <ActionIcon>
      <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" />
      <polyline points="17 21 17 13 7 13 7 21" />
      <polyline points="7 3 7 8 15 8" />
    </ActionIcon>
  ),
  send: (
    <ActionIcon>
      <path d="m22 2-7 20-4-9-9-4Z" />
      <path d="M22 2 11 13" />
    </ActionIcon>
  ),
  payment: (
    <ActionIcon>
      <line x1="12" x2="12" y1="2" y2="22" />
      <path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
    </ActionIcon>
  ),
  download: (
    <ActionIcon>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="m7 10 5 5 5-5" />
      <path d="M12 15V3" />
    </ActionIcon>
  ),
  customerView: (
    <ActionIcon>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </ActionIcon>
  ),
  duplicate: (
    <ActionIcon>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </ActionIcon>
  ),
  manufacturer: (
    <ActionIcon>
      <path d="M2 20a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8l-7 5V8l-7 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z" />
      <path d="M17 18h1M12 18h1M7 18h1" />
    </ActionIcon>
  ),
  present: (
    <ActionIcon>
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </ActionIcon>
  ),
  labels: (
    <ActionIcon>
      <path d="M3 7a2 2 0 0 1 2-2h9l6 6-9 9-8-8V7Z" />
      <path d="M7 9h.01" />
    </ActionIcon>
  ),
  trash: (
    <ActionIcon>
      <path d="M3 6h18" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M10 11v6M14 11v6" />
    </ActionIcon>
  ),
};

/**
 * One status-aware action (today only Present to Customer), rendered
 * as a button under the Progress timeline in the Order Details section.
 * `tone` optionally recolours a secondary button's text.
 */
type StageAction = {
  key: string;
  icon: ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  tone?: string;
};

/** Every bulk-edit field on "no change" — shared by `bulkState`'s initial value and `openBulkEdit`'s reset so the two can never drift apart. */
const EMPTY_BULK_STATE: BulkEditState = { blinds_type: '', material_id: '', cassette_id: '', bottom_rail_id: '', control_id: '', installation_id: '', color: '' };

export default function OrderDetail() {
  const id = useOrderRouteId();
  const askConfirm = useConfirm();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { data: existing, isLoading: loadingExisting, error: loadError, refetch: refetchExisting } = useOrder(id);
  const { data: editRequests } = useOrderEditRequests(id);
  // Same cache entry InstallationSection reads; here only to badge the
  // Appointments section when the customer has not agreed to a time yet.
  const { data: installAppt } = useOrderAppointment(id);

  // New-order customer pre-fill. An "Add order" link (e.g. from an
  // appointment's detail page) opens `/orders/new?customer=<id>`; the
  // customer is fetched and dropped into the picker so the consultant
  // starts on line items instead of re-finding a customer they were just
  // looking at. Only for a NEW order — an existing order hydrates its own
  // customer — and `useCustomer(undefined)` is disabled, so no request
  // fires when the param is absent or this is an edit.
  const prefillCustomerId = id ? undefined : searchParams.get('customer') ?? undefined;
  const prefillCustomerQ = useCustomer(prefillCustomerId);
  const prefillApplied = useRef(false);

  const materialsQ = useCatalogList<Material>('materials');
  const cassettesQ = useCatalogList<CassetteOption>('cassette-options');
  const bottomRailsQ = useCatalogList<BottomRailOption>('bottom-rail-options');
  const controlsQ = useCatalogList<ControlOption>('control-options');
  // Curtains-only catalogs. Fetched unconditionally: the blind type can
  // change mid-edit, and the preview must price the moment it does.
  const pleatTypesQ = useCatalogList<PleatType>('pleat-types');
  const installationQ = useCatalogList<InstallationOption>('installation-options');
  const blindTypesQ = useCatalogList<BlindType>('blind-types');
  const presetsQ = useCatalogList<PresetLineItem>('presets');
  const defaultsQ = useBlindTypeDefaults();
  const { data: company } = useCompanySettings();

  const createMut = useCreateOrder();
  const updateMut = useUpdateOrder();
  const sendInvoiceMut = useSendInvoice();
  const resolveCancelMut = useResolveCancelRequest();
  const resolveEditMut = useResolveEditRequest();
  const setStatusMut = useSetOrderStatus();
  const deleteMut = useDeleteOrder();
  const duplicateMut = useDuplicateOrder();
  const paymentMut = useRecordPayment();
  const receiptMut = useSendReceipt();
  const warrantyMut = useSendWarranty();
  const deletePaymentMut = useDeletePayment();
  const pendingEtransfersQ = useUnmatchedEtransfers();
  const dismissEtransferMut = useDismissEtransfer();
  const publicTokenMut = useOrderPublicToken();
  const dismissNoticeMut = useDismissPriceNotice();

  /**
   * The order-total price change dismissed in THIS session — the exact
   * `from → to` that was on screen at the click — or null.
   *
   * Needed beside the Worker's acknowledgement because that one records
   * the SAVED total: dismissing while an unsaved edit is on screen acks
   * a figure the editor is not showing, so without this the notice came
   * straight back when the dismissal's response (or any refetch)
   * replaced the order. The notice stays hidden only while the live
   * change still equals this one: a move of the total drops it (see the
   * pruning effect below the totals) and so does every save.
   */
  const [dismissedTotal, setDismissedTotal] = useState<QuotedPriceChange | null>(null);

  // ── Editor state ────────────────────────────────────────────────
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [orderDate, setOrderDate] = useState<Date>(new Date());
  const [expiryDate, setExpiryDate] = useState<Date | null>(null);
  // Optional estimate label (migration 47); '' is saved as null.
  const [title, setTitle] = useState('');
  const [expiryManual, setExpiryManual] = useState(false);
  // Expiry term chosen from the shortcut chips ("On receipt", 7 days…).
  // While set, the expiry date follows the order date; picking a date
  // directly clears it back to null.
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPresetId | null>(null);
  const [items, setItems] = useState<ItemDraft[]>([]);
  const [discountType, setDiscountType] = useState<DiscountType>('fixed');
  const [discountValue, setDiscountValue] = useState('');
  // ── Material usage dialog ───────────────────────────────────────
  // Both flags are lifted out of the dialog — see MaterialUsageDialogProps'
  // own JSDoc for why: `Modal` unmounts its children when closed, and the
  // trigger renders at two breakpoints that both stay mounted, so local
  // state would be wiped on dismissal and duplicated across widths.
  const [materialUsageOpen, setMaterialUsageOpen] = useState(false);
  /**
   * Windows ticked in the Material usage dialog, by line-draft key.
   *
   * Purely a reading aid: it feeds that dialog's selected-quantity total
   * and NOTHING else. It is not `selected` (the line-item selection that
   * drives bulk edit), it is never saved with the order, and no other
   * part of this page may read it.
   */
  const [materialUsagePicks, setMaterialUsagePicks] = useState<Set<string>>(new Set());
  const [hydrated, setHydrated] = useState(false);
  /**
   * The `content_version` the editor's on-screen edits are based on. NOT read
   * from `existing`: that query refetches on window focus without
   * re-hydrating the editor, so it can move ahead of what is on screen.
   */
  const loadedVersion = useRef<number | undefined>(undefined);
  /**
   * A revision Restore loaded into the editor, not yet saved: the next
   * save sends it as `restore_from_revision` (Design decision 8). Any
   * re-hydration discards it with the edits. `dismissed` only hides the
   * banner's "loaded" strip.
   */
  const [restoreFrom, setRestoreFrom] = useState<{ id: string; rev_no: number; dismissed: boolean } | null>(null);
  // The confirmed Restore whose revision copy is still loading.
  const [restoreRequest, setRestoreRequest] = useState<OrderRevisionSummary | null>(null);
  const revisionSourceQ = useRevisionSource(id, restoreRequest?.id ?? null);
  const [sheet, setSheet] = useState<'none' | 'customer' | 'preset' | 'payment' | 'send' | 'receipt' | 'warranty' | 'editItem' | 'bulkEdit' | 'bulkAdd' | 'cancelDeny'>('none');

  // ── Line item selection / edit state ────────────────────────────
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Keys awaiting the delete confirmation (one from a row's Delete, or the
  // whole selection from the toolbar); empty keeps `DeleteItemsDialog` closed.
  const [pendingDelete, setPendingDelete] = useState<string[]>([]);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<ItemDraft | null>(null);
  // Key of a just-added item whose editor is open for the first time;
  // canceling that editor discards the still-blank item.
  const [pendingNewKey, setPendingNewKey] = useState<string | null>(null);
  const [bulkState, setBulkState] = useState<BulkEditState>(EMPTY_BULK_STATE);
  const [customerTerm, setCustomerTerm] = useState('');
  const customersQ = useCustomerSearch(customerTerm);
  // Quick add-customer pop-up opened from the customer picker sheet.
  const [addingCustomer, setAddingCustomer] = useState(false);
  // Inline customer-record editor, opened by the pen on the customer card.
  // Separate from `addingCustomer` because the two dialogs edit different
  // things and may not both be open.
  const [editingCustomer, setEditingCustomer] = useState(false);

  // ── Mobile action bar geometry ──────────────────────────────────
  // The bar is `position: fixed`, which on iOS is positioned against the
  // LAYOUT viewport — so when the keyboard opens it stays where the
  // bottom of the screen used to be, on top of the field being typed
  // into. Hide it while typing; it slides back on blur.
  const keyboardOpen = useKeyboardOpen();
  const [actionBar, setActionBar] = useState<HTMLDivElement | null>(null);

  // Publish the bar's measured height as `--action-bar-h` so the page can
  // reserve exactly that much bottom padding. The bar is one to three
  // button rows depending on lifecycle stage, so any constant would leave
  // the last item row buried at some stage.
  useEffect(() => {
    if (!actionBar) return;
    const root = document.documentElement;
    const publish = () =>
      root.style.setProperty('--action-bar-h', `${actionBar.offsetHeight}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(actionBar);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--action-bar-h');
    };
  }, [actionBar]);

  // ── Sticky head geometry ────────────────────────────────────────
  // The page header and the document-action toolbar pin together as one
  // block. The summary rail must stick directly below it, and the
  // block's height is not a constant: it grows when the document
  // actions wrap to a second row, and again at `lg` where the title
  // steps up a size. Measured and published as `--order-head-h` for the
  // same reason `--action-bar-h` exists — a hard-coded offset here was
  // already wrong at most widths.
  const [stickyHead, setStickyHead] = useState<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!stickyHead) return;
    const root = document.documentElement;
    const publish = () =>
      root.style.setProperty('--order-head-h', `${stickyHead.offsetHeight}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(stickyHead);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--order-head-h');
    };
  }, [stickyHead]);

  // Payment entry form state (used by the Record Payment sheet).
  const [payAmount, setPayAmount] = useState('');
  const [payDate, setPayDate] = useState<Date>(new Date());
  const [payNote, setPayNote] = useState('');
  // The pending e-Transfer being applied by this payment, if any.
  const [payEtransferId, setPayEtransferId] = useState<string | null>(null);
  // Idempotency key for the payment being entered. Minted afresh each time
  // the sheet is opened or an e-Transfer is applied (a new intent) and kept
  // across retries of the same open sheet, so a double tap or retried
  // request is recorded once while a different payment never reuses it.
  const [payClientKey, setPayClientKey] = useState(() => crypto.randomUUID());

  // Send-invoice sheet — optional note included in the email.
  const [sendMessage, setSendMessage] = useState('');

  // The multi-estimate send picker (`SendEstimatesDialog`), opened by Send on
  // an estimate once the page has saved. Rendered from this page's own state;
  // it has no route of its own.
  const [estimatePickerOpen, setEstimatePickerOpen] = useState(false);

  // The customer-facing URL shown (with a Copy button) inside the invoice
  // send sheet, so the consultant can pass the page along over WhatsApp/SMS
  // instead of emailing it. `null` while the capability token is still
  // being minted; the error string replaces the field if minting fails,
  // which must NOT block the email itself.
  const [sendLink, setSendLink] = useState<string | null>(null);
  const [sendLinkError, setSendLinkError] = useState<string | null>(null);

  // Send-receipt sheet state: the payment row being receipted and the
  // optional personal message included in the receipt email.
  const [receiptPayment, setReceiptPayment] = useState<Payment | null>(null);
  const [receiptMessage, setReceiptMessage] = useState('');

  // Send-warranty sheet: the optional personal message included in the
  // warranty email. There is no per-row state — one certificate covers
  // the whole order.
  const [warrantyMessage, setWarrantyMessage] = useState('');

  // Optional explanation emailed to the customer when DENYING their
  // cancellation request (accepting sends nothing).
  const [cancelDenyMessage, setCancelDenyMessage] = useState('');

  // ── Section layout ──────────────────────────────────────────────
  // The middle column shows ONE section at a time, chosen from the left
  // rail (xl+) or the tab strip (below xl). It lives in `?view=` so a
  // reload or Back returns to the same section; see `orderSections.ts`.
  // Every editor state hook above stays HERE, not in the sections, so
  // switching sections never discards unsaved edits.
  const section = resolveOrderSection(searchParams.get(ORDER_SECTION_PARAM), Boolean(id));
  const [navCollapsed, toggleNavCollapsed] = useCollapsedPanel(PANEL_STORAGE_KEYS.nav);
  const [pricingCollapsed, togglePricingCollapsed] = useCollapsedPanel(PANEL_STORAGE_KEYS.pricing);
  // Per-item prices in the pricing panel sit behind an "Items" disclosure,
  // closed on every visit so the totals are what the panel shows first.
  const [pricingItemsOpen, setPricingItemsOpen] = useState(false);

  /**
   * Switches the middle column. `replace` keeps section hops out of the
   * history stack, so Back leaves the order instead of replaying tabs;
   * other params (e.g. a new order's `?customer=`) are preserved. The
   * window scrolls to the top because the new section starts there.
   */
  function selectSection(next: OrderSectionId) {
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        params.set(ORDER_SECTION_PARAM, next);
        return params;
      },
      { replace: true },
    );
    window.scrollTo({ top: 0 });
  }

  // Installation propose/change sheet (lives in InstallationSection;
  // lifted here so the ready-status actions panel can open it too).
  const [installSheetOpen, setInstallSheetOpen] = useState(false);

  // Hydrate once from a loaded order.
  useEffect(() => {
    if (id && existing && !hydrated) {
      const savedOrderDate = fromIso(existing.order_date);
      const savedExpiry = fromIso(existing.expiry_date);
      setCustomer(existing.customer ?? null);
      setOrderDate(savedOrderDate);
      setExpiryDate(savedExpiry);
      setTitle(existing.title ?? '');
      setExpiryManual(true); // persisted expiry counts as chosen
      // Only the resolved dates are stored, so the term that produced
      // them is re-derived — otherwise re-opening a saved order shows an
      // empty chip row and the choice looks like it was lost.
      setExpiryPreset(presetFromDates(savedOrderDate, savedExpiry));
      setItems(draftsFromLineItems(existing.line_items ?? [], holdsPriceLock(existing.status)));
      setDiscountType(existing.discount_type);
      setDiscountValue(existing.discount_value ? String(existing.discount_value) : '');
      setRestoreFrom(null);
      loadedVersion.current = existing.content_version;
      setHydrated(true);
    }
  }, [id, existing, hydrated]);

  /**
   * A comparable snapshot of what Save would send — the editor's own
   * render keys stripped — so "dirty" means an actual edit, not a
   * re-render. Compared against `savedSnapshot`, set on hydrate and after
   * every successful save.
   *
   * The four server-owned draft fields (`ServerItemFields`: lock,
   * previously_quoted, quoted_base, notice_ack_base) are stripped too:
   * Save never sends them, and `applyServerFields` rewrites them after a
   * save, a send or a dismissal refetches the order — counting them would
   * make the leave guard prompt on a page with no unsaved edit.
   */
  const editorSnapshot = useMemo(
    () =>
      JSON.stringify({
        customer: customer?.id ?? null,
        orderDate: toIso(orderDate),
        expiryDate: expiryDate ? toIso(expiryDate) : null,
        title,
        discountType,
        discountValue,
        items: items.map(
          ({
            key: _key,
            lock: _lock,
            previously_quoted: _quoted,
            quoted_base: _quotedBase,
            notice_ack_base: _noticeAck,
            ...rest
          }) => ({
            ...rest,
            addons: rest.addons.map(({ key: _addonKey, ...a }) => a),
          })
        ),
      }),
    [customer, orderDate, expiryDate, title, discountType, discountValue, items]
  );
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  // Baseline once the loaded order has hydrated (existing order) — a new
  // order is dirty as soon as it has an item. A pending revision restore
  // (`restoreFrom`) is unsaved too, even when its copy happens to match
  // the snapshot: leaving drops the `restore_from_revision` the next save
  // would send, and with it Rev N's prices for untouched items.
  useEffect(() => {
    if (id && hydrated && savedSnapshot === null) setSavedSnapshot(editorSnapshot);
  }, [id, hydrated, savedSnapshot, editorSnapshot]);
  const dirty = id
    ? (savedSnapshot !== null && editorSnapshot !== savedSnapshot) || restoreFrom !== null
    : items.length > 0;
  useLeaveGuard(dirty);

  // ── Unsaved edits kept on this device (`orderDraftStore.ts`) ────
  const [draftOffer, setDraftOffer] = useState<StoredOrderDraft | null>(null);
  const draftLookedUp = useRef(false);
  const draftWritten = useRef(false);

  /** Copies the editor's current state to this device. */
  function keepDraftOnDevice() {
    draftWritten.current = saveDraft(id, {
      savedAt: Date.now(),
      baseVersion: loadedVersion.current ?? null,
      customer,
      orderDate: toIso(orderDate),
      expiryDate: expiryDate ? toIso(expiryDate) : null,
      title,
      discountType,
      discountValue,
      items,
      restoreFrom: restoreFrom ? { id: restoreFrom.id, rev_no: restoreFrom.rev_no } : null,
    });
  }

  // Look for a stored copy once: a saved order after its baseline exists
  // (so "dirty" is measured against the server's copy), a new one on mount.
  useEffect(() => {
    if (draftLookedUp.current || (id && savedSnapshot === null)) return;
    draftLookedUp.current = true;
    setDraftOffer(loadDraft(id));
  }, [id, savedSnapshot]);

  // While there are unsaved edits, keep the copy current; debounced so
  // typing costs one write. Paused while a stored copy is on offer, which
  // it would overwrite. `savedSnapshot` is a dependency so that edits made
  // DURING a save, whose copy the save clears, are written again. Edits
  // undone by hand leave nothing to recover, so the copy goes too.
  useEffect(() => {
    if (draftOffer) return;
    if (!dirty) {
      if (draftWritten.current && (!id || savedSnapshot !== null)) {
        clearDraft(id);
        draftWritten.current = false;
      }
      return;
    }
    const timer = window.setTimeout(keepDraftOnDevice, 800);
    return () => window.clearTimeout(timer);
    // `editorSnapshot` stands for every field the writer reads.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [id, dirty, draftOffer, editorSnapshot, savedSnapshot, restoreFrom]);

  /**
   * Puts a stored copy into the editor as unsaved edits. The next save
   * sends the version they were made against, so a copy older than another
   * save meets the "changed somewhere else" question instead of silently
   * overwriting it.
   */
  function restoreDraft(draft: StoredOrderDraft) {
    const draftOrderDate = fromIso(draft.orderDate);
    const draftExpiry = draft.expiryDate ? fromIso(draft.expiryDate) : null;
    setCustomer(draft.customer);
    setOrderDate(draftOrderDate);
    setExpiryDate(draftExpiry);
    setExpiryManual(true);
    setExpiryPreset(draftExpiry ? presetFromDates(draftOrderDate, draftExpiry) : null);
    setTitle(draft.title);
    setDiscountType(draft.discountType);
    setDiscountValue(draft.discountValue);
    // Locks and notices belong to the server: take today's, unless a
    // pending revision restore brought its own.
    setItems(
      existing && !draft.restoreFrom
        ? applyServerFields(
            draft.items,
            serverFieldsByUid(existing.line_items ?? [], holdsPriceLock(existing.status))
          )
        : draft.items
    );
    setSelected(new Set());
    setRestoreFrom(draft.restoreFrom ? { ...draft.restoreFrom, dismissed: false } : null);
    if (draft.baseVersion !== null) loadedVersion.current = draft.baseVersion;
    // A `?customer=` link must not replace the restored customer.
    prefillApplied.current = true;
    draftWritten.current = true;
    setDraftOffer(null);
  }

  /** The Discard button: the only answer that deletes a stored copy. */
  function discardDraft() {
    clearDraft(id);
    setDraftOffer(null);
  }

  // Restore: once the confirmed revision's copy arrives, it replaces the
  // title, discount and items (customer, dates and terms stay) as unsaved
  // edits, and is remembered for the next save.
  useEffect(() => {
    if (!restoreRequest || !existing) return;
    if (revisionSourceQ.isError) {
      toast.error(revisionSourceQ.error.message);
      setRestoreRequest(null);
      return;
    }
    if (!revisionSourceQ.data) return;
    const restored = draftsFromRevision(revisionSourceQ.data.source, holdsPriceLock(existing.status));
    setTitle(restored.title ?? '');
    setDiscountType(restored.discount_type);
    setDiscountValue(restored.discount_value ? String(restored.discount_value) : '');
    setItems(restored.items);
    setSelected(new Set());
    setRestoreFrom({ id: restoreRequest.id, rev_no: revisionSourceQ.data.rev_no, dismissed: false });
    setRestoreRequest(null);
  }, [restoreRequest, revisionSourceQ.data, revisionSourceQ.isError, revisionSourceQ.error, existing]);

  /**
   * Keeps the server-owned half of each line-item draft in step with the
   * order, without rebuilding the drafts and losing unsaved edits.
   *
   * The event this exists for is SENDING the estimate again: the Worker
   * re-stamps every item and clears every dismissal, so each price-update
   * notice should fall silent — but the drafts hydrate once, so their
   * copy of the stamp would otherwise still be the PREVIOUS send's figure
   * until the page was reloaded. It also catches the acknowledgement
   * written by a dismissal, and the re-lock written by a save.
   *
   * The local order-total dismissal is NOT dropped here: a refetch is not
   * a change of the total, and dropping it was what made Dismiss undo
   * itself. A re-send moves the stamp, which changes the notice's `from`
   * and so unhides it through the pruning effect anyway.
   */
  useEffect(() => {
    // A pending restore carries the revision's locks; the current rows' would undo them.
    if (!hydrated || !existing || restoreFrom) return;
    const byUid = serverFieldsByUid(existing.line_items ?? [], holdsPriceLock(existing.status));
    setItems((list) => applyServerFields(list, byUid));
  }, [existing, hydrated, restoreFrom]);

  // Drop the pre-filled customer in once it arrives, and only if the
  // consultant hasn't already picked one — a later change or clear from
  // the picker is never undone. The ref keeps this to a single apply,
  // even though the effect re-runs as `customer` changes.
  useEffect(() => {
    if (id || prefillApplied.current) return;
    if (prefillCustomerQ.data && !customer) {
      setCustomer(prefillCustomerQ.data);
      prefillApplied.current = true;
    }
  }, [id, prefillCustomerQ.data, customer]);

  // Expiry follows the order date in two cases: a chip term is selected
  // (its offset is re-applied whenever the order date moves), or nothing
  // has been chosen yet and the company default_expiry_days applies. A
  // date picked straight from the expiry DatePicker clears the term and
  // sets `expiryManual`, which pins it.
  useEffect(() => {
    if (expiryPreset) {
      setExpiryDate(expiryFromPreset(orderDate, expiryPreset));
      return;
    }
    if (expiryManual) return;
    // An order being opened carries its own expiry: until it has
    // hydrated, the default must not write anything. Both effects can
    // fire in the SAME commit — `company` settling changes this one's
    // deps just as the order arrives — and this one runs second, so
    // without the guard the default overwrote the saved date. A chip
    // hid the damage by recomputing on the next pass; a hand-picked
    // date had nothing to restore it.
    if (id && !hydrated) return;
    const days = company?.default_expiry_days ?? 14;
    const d = new Date(orderDate);
    d.setDate(d.getDate() + days);
    setExpiryDate(d);
  }, [orderDate, company, expiryManual, expiryPreset, id, hydrated]);

  const catalogs: Catalogs = useMemo(
    () => ({
      materials: materialsQ.data ?? [],
      cassettes: cassettesQ.data ?? [],
      bottomRails: bottomRailsQ.data ?? [],
      controls: controlsQ.data ?? [],
      blindTypes: blindTypesQ.data ?? [],
      pleatTypes: pleatTypesQ.data ?? [],
      installationOptions: installationQ.data ?? [],
      defaults: defaultsQ.data ?? [],
    }),
    [
      materialsQ.data,
      cassettesQ.data,
      bottomRailsQ.data,
      controlsQ.data,
      blindTypesQ.data,
      pleatTypesQ.data,
      installationQ.data,
      defaultsQ.data,
    ]
  );

  /**
   * A brand-new blind starts with no hardware chosen: nothing is scoped
   * until a blind type is picked, so guessing a house default by NAME
   * here would just be overwritten (or wrong) once a type is selected.
   * The type dropdown (`BlindTypeSelect`, via `applyTypeDefaults`) fills
   * material and every hardware slot with that type's SAVED defaults from
   * Settings the moment a type is chosen. Used by the single-blind path
   * (`addBlind`) so a freshly added blind starts identically blank every
   * time.
   */
  const blindDefaults: BlindDraftDefaults = { cassette_id: '', bottom_rail_id: '', control_id: '' };

  // ── Live totals (client preview; server recomputes on save) ────
  const itemPrices = useMemo(
    () =>
      items.map((it) =>
        it.item_type === 'blind'
          ? blindDraftPrice(it, catalogs)?.total ?? 0
          : flatDraftPrice(it)?.total ?? 0
      ),
    [items, catalogs]
  );
  // A hidden item keeps its price on screen — the consultant has to see
  // what is being left out — but never reaches the subtotal. Mirrors the
  // Worker, which filters its resolved rows the same way.
  const totals = useMemo(
    () =>
      calculateTotals({
        lineTotals: itemPrices.filter((_, i) => !items[i].hidden),
        discount_type: discountType,
        discount_value: Number(discountValue) || 0,
      }),
    [itemPrices, items, discountType, discountValue]
  );

  // The order-total notice before the local dismissal is applied.
  const totalChange = orderTotalChange(existing, totals.total);
  // A dismissal holds only while the total stays where it was dismissed:
  // once the live change differs (an edit moved the total, a re-send
  // moved the stamp, or the Worker's own ack now hides it), it is spent.
  const totalFrom = totalChange?.from ?? null;
  const totalTo = totalChange?.to ?? null;
  useEffect(() => {
    const live = totalFrom === null || totalTo === null ? null : { from: totalFrom, to: totalTo };
    setDismissedTotal((prev) => (prev === null || sameChange(prev, live) ? prev : null));
  }, [totalFrom, totalTo]);

  /**
   * Fabric usage for the Material usage dialog, computed HERE rather than
   * inside it because both the dialog and its trigger read it, and the
   * trigger renders at two breakpoints. One aggregation, one answer.
   */
  const materialUsage = useMemo(() => summarizeMaterialUsage(items, catalogs), [items, catalogs]);

  const status = existing?.status ?? 'draft';
  /** The list this record belongs to: Orders once confirmed, Estimates before. */
  const listPath = isConfirmedStatus(status) ? '/orders' : '/estimates';
  /**
   * Visible items still incomplete — they price at $0, so the running
   * total leaves them out and says so. Hidden ones are already outside
   * the total; they still block Send (see `leaveDraftMessage`). Only
   * drafts are judged: a sent or confirmed order is never re-judged
   * against today's Settings scoping, so this is 0 for them.
   */
  const incompleteVisible = useMemo(
    () =>
      status === 'draft'
        ? items.filter((it) => !it.hidden && draftMissingFields(it, catalogs).length > 0).length
        : 0,
    [status, items, catalogs]
  );
  /** Why this draft cannot leave draft yet, or null. Only drafts are judged. */
  const leaveDraftMessage = useMemo(
    () => (status === 'draft' ? firstIncompleteDraftMessage(items, catalogs) : null),
    [status, items, catalogs]
  );
  // Orders are editable at every lifecycle stage — the Worker recomputes
  // totals authoritatively on every save, regardless of status.
  const readOnly = false;
  const postConfirm = POST_CONFIRM.includes(status as (typeof POST_CONFIRM)[number]);
  const saving = createMut.isPending || updateMut.isPending;
  const canAct = !readOnly && !saving;

  // Estimate until confirmed; Invoice once confirmed. Drives the Send /
  // Download button labels and which email is sent.
  const isInvoice = postConfirm;
  const docLabel = isInvoice ? 'Invoice' : 'Estimate';

  // Authoritative money for confirmed orders comes from the server row.
  const orderTotal = Number(existing?.total ?? totals.total);
  const amountPaid = Number(existing?.amount_paid ?? 0);
  const balance = Math.round((orderTotal - amountPaid) * 100) / 100;

  // ── Draft list operations ───────────────────────────────────────
  /**
   * Removes one line item and prunes it out of `selected` too.
   *
   * Without the prune, deleting a currently-selected row via its own
   * Delete button leaves a phantom key in the Set: the toolbar's "N
   * selected" count stays stale and a later bulk-delete would count, and
   * try to delete, a row that is already gone (`pruneSelection`, mirroring
   * `LineItemList`'s own pruning of its `expanded` Set on the identical
   * membership change).
   */
  function removeItem(key: string) {
    const next = items.filter((it) => it.key !== key);
    setItems(next);
    setSelected((prev) => pruneSelection(prev, next));
  }
  /**
   * Clones a line item (fresh key and identity, copied panels) right
   * after the original.
   *
   * The clone is a NEW row, so it must NOT inherit the source's `uid`:
   * two rows claiming one identity would make the Worker's visibility
   * diff ambiguous on save. Its `hidden` state is inherited, because a
   * copy of a hidden item is one too until told otherwise.
   */
  function duplicateItem(key: string) {
    setItems((list) => {
      const idx = list.findIndex((it) => it.key === key);
      if (idx === -1) return list;
      const src = list[idx];
      // `lock: null` for the same reason as `uid: null`: the copy is a
      // NEW item that no confirmation has ever priced, so it is quoted
      // from today's catalog rather than inheriting a frozen price it was
      // never given. `previously_quoted` and `quoted_base` go with them:
      // a copy was never sent to anyone, so it must satisfy today's
      // hardware requirements and has no earlier figure to be compared
      // against.
      const fresh = {
        key: nextKey(),
        uid: null,
        lock: null,
        previously_quoted: false,
        quoted_base: null,
        notice_ack_base: null,
      } as const;
      const copy: ItemDraft =
        src.item_type === 'blind'
          ? { ...src, ...fresh, panels: [...src.panels] }
          : { ...src, ...fresh };
      const next = list.slice();
      next.splice(idx + 1, 0, copy);
      return next;
    });
  }
  /**
   * Flips one line item's visibility.
   *
   * A hidden item keeps its place and its price in the editor but leaves
   * the order total and every document — estimate, invoice, customer
   * page, warranty, labels, cut sheet. The caller must not offer this
   * once the order is confirmed: the Worker refuses the save with a 400,
   * and the button is disabled there for the same reason.
   */
  function toggleHidden(key: string) {
    setItems((list) =>
      list.map((it) => (it.key === key ? { ...it, hidden: !it.hidden } : it))
    );
  }
  /**
   * Moves a line item one position up (-1) or down (+1) in display order;
   * no-ops at either edge. Feeds `LineItemList`'s `onMove`, which
   * `LineItemRow`'s 3-dot menu calls from its Move up/down items — those
   * are themselves disabled at the first/last row, so the no-op here is a
   * backstop, not the only guard.
   */
  function moveItem(key: string, dir: -1 | 1) {
    setItems((list) => {
      const idx = list.findIndex((it) => it.key === key);
      const to = idx + dir;
      if (idx === -1 || to < 0 || to >= list.length) return list;
      const next = list.slice();
      const [row] = next.splice(idx, 1);
      next.splice(to, 0, row);
      return next;
    });
  }
  /**
   * Reorders line items by drag-and-drop: moves the item identified by
   * `activeKey` to the position of the item identified by `overKey`.
   * Feeds `LineItemList`'s `onReorder`, called from its `DndContext`'s
   * `onDragEnd` once a drag lands on a different row than it started on.
   *
   * Uses `arrayMove` from `@dnd-kit/sortable` rather than hand-rolling the
   * splice `moveItem` above uses, because a drag can land anywhere in the
   * list (not just one slot up or down) — `arrayMove` handles that
   * distance uniformly and immutably. No-ops (returns the same list) if
   * either key is not found, mirroring `moveItem`'s edge-case guard.
   *
   * This is the ENTIRE persistence story for the new order: nothing here
   * writes a `position` field. The Worker derives each line item's saved
   * position from its index in the save payload array, so reordering this
   * in-memory array is the whole job — the next save carries the new
   * order through untouched.
   */
  function reorderItems(activeKey: string, overKey: string) {
    setItems((list) => {
      const from = list.findIndex((it) => it.key === activeKey);
      const to = list.findIndex((it) => it.key === overKey);
      if (from === -1 || to === -1) return list;
      return arrayMove(list, from, to);
    });
  }
  function addBlind() {
    // Nothing is seeded yet — no blind type, no material, no hardware —
    // because nothing can be validated or scoped before a type is chosen.
    // The type dropdown (`BlindTypeSelect`) then applies that type's
    // SAVED defaults from Settings via `applyTypeDefaults`, which also
    // clears whichever slot the chosen type does not use and seeds
    // `attributes` from it. The factory also seeds the identity fields
    // (no uid until the first save, visible), so this path and the Bulk
    // Add sheet's own section factory (`newBulkSection` in `bulkAdd.ts`,
    // which calls this same `newBlindDraft`) cannot disagree on what a
    // blank draft looks like.
    const draft = newBlindDraft(nextKey(), blindDefaults);
    setItems((list) => [...list, draft]);
    openNewItemEdit(draft);
  }
  function addPreset(preset: PresetLineItem) {
    setItems((list) => [
      ...list,
      {
        key: nextKey(),
        uid: null,
        hidden: false,
        item_type: 'preset',
        // The catalog name becomes the headline and its description the
        // body. These used to be concatenated into one string, which left
        // no way to emphasise the name on a document.
        title: preset.name,
        description: preset.description ?? '',
        preset_id: preset.id,
        quantity: '1',
        unit_price: String(preset.unit_price),
        ...NO_ADJUSTMENTS,
      },
    ]);
    setSheet('none');
  }
  function addCustom() {
    const draft: FlatDraft = {
      key: nextKey(),
      uid: null,
      hidden: false,
      item_type: 'custom',
      title: '',
      description: '',
      preset_id: null,
      quantity: '1',
      unit_price: '',
      ...NO_ADJUSTMENTS,
    };
    setItems((list) => [...list, draft]);
    openNewItemEdit(draft);
  }

  /** Opens the edit popup for a freshly-added item (discarded on cancel). */
  function openNewItemEdit(draft: ItemDraft) {
    setEditDraft({ ...draft } as ItemDraft);
    setEditingKey(draft.key);
    setPendingNewKey(draft.key);
    setSheet('editItem');
  }

  // ── Selection helpers ─────────────────────────────────────────────
  function toggleSelect(key: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function toggleAll() {
    if (selected.size === items.length) {
      setSelected(new Set());
    } else {
      setSelected(new Set(items.map((it) => it.key)));
    }
  }

  /** Toolbar Delete: asks `DeleteItemsDialog` to confirm the whole selection. */
  function handleBulkDelete() {
    if (selected.size === 0) return;
    setPendingDelete([...selected]);
  }

  /**
   * Runs the delete the user just confirmed in `DeleteItemsDialog`, for
   * one row or a bulk selection alike, then prunes `selected` against the
   * surviving list for the same phantom-key reason as `removeItem`.
   * `removeItem` itself stays unconfirmed: `cancelEdit` uses it to drop a
   * never-saved new row, which is not a delete the user asked for.
   */
  function confirmPendingDelete() {
    const doomed = new Set(pendingDelete);
    const next = items.filter((it) => !doomed.has(it.key));
    setItems(next);
    setSelected((prev) => pruneSelection(prev, next));
    setPendingDelete([]);
  }

  // ── Individual item edit ──────────────────────────────────────────
  function openEdit(key: string) {
    const item = items.find((it) => it.key === key);
    if (!item) return;
    setEditDraft({ ...item } as ItemDraft);
    setEditingKey(key);
    setSheet('editItem');
  }

  function saveEdit() {
    if (!editDraft || !editingKey) return;
    setItems((list) => list.map((it) => (it.key === editingKey ? editDraft : it)));
    setEditDraft(null);
    setEditingKey(null);
    setPendingNewKey(null);
    setSheet('none');
  }

  function cancelEdit() {
    // A brand-new item that was never saved is removed on cancel.
    if (pendingNewKey) removeItem(pendingNewKey);
    setEditDraft(null);
    setEditingKey(null);
    setPendingNewKey(null);
    setSheet('none');
  }

  // ── Bulk edit (material / hardware slots of ONE blind type) ───────
  /**
   * Opens the bulk popup for a selection that has already been checked to
   * be blinds — of one shared type, of several, or of none yet; the form
   * asks for a type in the latter two cases. Every field starts empty
   * ("No change") on each open, so a previous run can never re-apply
   * itself.
   */
  function openBulkEdit() {
    if (!bulkEditSelection(items, selected).ok) return;
    setBulkState(EMPTY_BULK_STATE);
    setSheet('bulkEdit');
  }

  /**
   * Writes the current bulk-edit patch onto every selected item.
   *
   * What each item becomes is entirely `applyBulkPatch`'s call — it
   * already passes a non-blind item through untouched and re-scopes a
   * blind-type change per item, so this only has to map the selection
   * over it once; the rule is tested there and cannot drift from the note
   * the form shows.
   */
  function applyBulkEdit() {
    setItems((list) => list.map((it) => (selected.has(it.key) ? applyBulkPatch(it, bulkState, catalogs) : it)));
    setSelected(new Set());
    setSheet('none');
  }

  /**
   * Saves (create or update); resolves to the saved order id.
   *
   * An update carries the `content_version` this editor loaded. If the
   * Worker answers `version_conflict`, the order was saved from another
   * tab or device in the meantime: nothing was written, the edits stay on
   * screen, and the staff member chooses between overwriting (a second
   * call with `overwrite`) and cancelling to reload.
   */
  async function save(options: { overwrite?: boolean } = {}): Promise<string | null> {
    const snapshotAtSave = editorSnapshot;
    const payload = buildOrderPayload({
      customer, orderDate, expiryDate, title, discountType, discountValue, items, catalogs, status,
    });
    if (typeof payload === 'string') {
      toast.error(payload);
      return null;
    }
    // Up to date before the request: a rejected session signs out and
    // unmounts this page before the debounced copy would be written.
    if (dirty) keepDraftOnDevice();
    try {
      const updateInput = withExpectedVersion(
        restoreFrom ? { ...payload, restore_from_revision: restoreFrom.id } : payload,
        loadedVersion.current,
        options.overwrite === true
      );
      const saved = id
        ? await updateMut.mutateAsync({ id, input: updateInput })
        : await createMut.mutateAsync(payload);
      setSavedSnapshot(snapshotAtSave);
      clearDraft(id); // the server has these edits now
      loadedVersion.current = saved.content_version;
      setRestoreFrom(null);
      // A save ends any dismissal; the Worker drops its acknowledgement
      // on the same save, so the notice speaks again if the total still
      // differs from what the customer was sent.
      setDismissedTotal(null);
      // Carry the open section across the new-order → saved-order URL
      // change, but not `?customer=`, which only seeds a NEW order.
      if (!id) navigate(`${orderPath(saved)}?${ORDER_SECTION_PARAM}=${section}`, { replace: true });
      return saved.id;
    } catch (e) {
      // Must precede the restore-409 branch below, which would swallow it.
      if (e instanceof ApiError && e.code === 'version_conflict') {
        const overwrite = await askConfirm({
          title: 'This order was changed somewhere else',
          message:
            'It was saved from another tab or device after you opened it, so nothing was saved just now. ' +
            'Overwrite it with what is on your screen, or cancel and reload the page to see the other version first.',
          confirmLabel: 'Overwrite with mine',
          cancelLabel: 'Cancel',
          tone: 'danger',
        });
        return overwrite ? save({ overwrite: true }) : null;
      }
      // A refused restore (the estimate was confirmed meanwhile) must not
      // linger: a later Save would PUT the revision's content without its
      // locks. Discard it with the edits, re-hydrating from the server.
      if (restoreFrom && e instanceof ApiError && e.status === 409 && e.code !== 'version_conflict') {
        setRestoreFrom(null);
        setHydrated(false);
        void refetchExisting();
        toast.error(`Rev ${restoreFrom.rev_no} was discarded: the estimate's status has changed.`);
        return null;
      }
      toast.error(e instanceof Error ? e.message : 'Save failed.');
      return null;
    }
  }

  async function handleSaveDraft() {
    if (await save()) toast.success('Order saved.');
  }

  /**
   * Restore on an earlier revision in the banner's history: confirms,
   * then requests that revision's copy, which the restore effect loads
   * into the editor. Nothing is saved or sent here.
   */
  async function handleRestore(revision: OrderRevisionSummary) {
    if (!existing) return;
    const ok = await askConfirm({
      title: `Replace the current estimate with Rev ${revision.rev_no}?`,
      message:
        "Unsaved edits will be lost. The customer won't see it until you send." +
        (holdsPriceLock(existing.status) ? '' : " Prices will use today's catalog."),
      confirmLabel: 'Restore',
    });
    if (ok) setRestoreRequest(revision);
  }

  /**
   * Whether this estimate's expiry date has already passed.
   *
   * Read from the EDITOR's `expiryDate`, not the saved row, so a consultant
   * who has just pushed the expiry out can send straight away — and so one
   * who has not is stopped before anything is written. `toIso` is this
   * page's single notion of a calendar day and the comparison is
   * lexicographic over `YYYY-MM-DD`, as everywhere else in this codebase;
   * no `Date` arithmetic, and no second "today" introduced here.
   *
   * It is load-bearing for Send because a lapsed estimate does not announce
   * itself through `status`: the API's defensive expiry sweep only flips
   * `sent` rows, so a lapsed DRAFT still reads `draft` and still passes
   * {@link showSend}. The picker, meanwhile, lists only estimates whose
   * `expiry_date` is today or later — so without this guard Send would save,
   * open an all-ticked list that silently LACKS the order the consultant is
   * looking at, and email the wrong set.
   */
  const estimateLapsed =
    !isInvoice && expiryDate !== null && toIso(expiryDate) < toIso(new Date());

  /**
   * The Send button's handler. An estimate and an invoice go different ways:
   *
   * - **Estimate** — saves first, then opens the multi-estimate picker
   *   (`SendEstimatesDialog`) for this order's customer. The picker reads the
   *   customer's estimates from the database, so without the save an unsaved
   *   edit would be emailed, and frozen, at its OLD figures; a failed save
   *   (validation or network, already toasted by `save`) opens nothing.
   *   A brand-new order is the one exception to "then opens": `save` moves it
   *   onto its saved URL, which remounts this page and would discard the
   *   dialog's state, so it only reports the save and asks for a second tap.
   * - **Invoice** — opens the send sheet (message box) and, for an
   *   already-saved order, resolves the customer-facing link shown beside the
   *   Copy button. The sheet opens FIRST and the token is minted afterwards:
   *   the mint is a network round trip, and the message box must not wait on
   *   it. A failure only degrades the copy field (the same email the button
   *   sends still carries the link), so it is surfaced inline rather than as
   *   a toast.
   *
   * Both paths first block with a toast when the customer has no email, and
   * the estimate path also blocks a lapsed expiry date ({@link estimateLapsed}).
   */
  async function openSend() {
    if (leaveDraftMessage) return toast.error(leaveDraftMessage);
    if (!customer?.email) return toast.error('This customer has no email address.');
    if (!isInvoice) {
      if (estimateLapsed) return toast.error(EXPIRED_ESTIMATE_SEND_MESSAGE);
      const savedId = await save();
      if (!savedId) return;
      if (!id) {
        return toast.success('Estimate saved. Press Send again to choose what to email.');
      }
      setEstimatePickerOpen(true);
      return;
    }
    setSendMessage('');
    setSendLink(null);
    setSendLinkError(null);
    setSheet('send');
    if (!id) return;
    try {
      const { public_token } = await publicTokenMut.mutateAsync(id);
      setSendLink(`${window.location.origin}/customer/${public_token}`);
    } catch (e) {
      setSendLinkError(e instanceof Error ? e.message : 'Could not prepare the link.');
    }
  }

  /** Submits the invoice send sheet. */
  async function submitSend() {
    await handleSendInvoice(sendMessage.trim() || undefined);
  }

  async function handleSendInvoice(message?: string) {
    if (!id) return;
    if (!customer?.email) return toast.error('This customer has no email address.');
    try {
      await sendInvoiceMut.mutateAsync({ id, message });
      toast.success(`Invoice sent to ${customer.email}.`);
      setSheet('none');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Send failed.');
    }
  }

  /**
   * Opens the customer presentation view.
   *
   * Saves first, for the same reason `handleSetStatus` does: the page reads
   * the SERVER row, so on a draft that has just been typed an unsaved
   * order would be presented empty or stale. Navigates in the SAME tab
   * rather than opening one — a `window.open` after an `await` is treated
   * as a popup and blocked, and handing one tablet across a table beats
   * juggling tabs anyway.
   */
  async function handlePresent() {
    const savedId = await save();
    if (!savedId) return;
    navigate(existing ? orderPath(existing, 'present') : `/orders/${savedId}/present`);
  }

  /**
   * Index of the order's current stage in {@link STAGES}. An `expired`
   * estimate has no node of its own and sits where a lapsed `sent`
   * estimate would — just past Sent — so the timeline can still show it
   * and offer every stage as a move. Shared by `handleSetStatus` (move
   * direction) and the timeline card (node styling).
   */
  const stageIndex = STAGES.findIndex((s) => s.key === status);
  const curIdx = status === 'expired' ? 2 : stageIndex;

  /**
   * Moves the order to any lifecycle stage — the team member's manual
   * override. Forward, backward, and across-stage moves all go through
   * the one Worker route, which reconciles the stage timestamps.
   *
   * This is a bookkeeping action and NEVER emails the customer: sending
   * the estimate is the exclusive job of the Send button in the top bar
   * (see `openSend`). A backward move is destructive enough to
   * name its consequence in the prompt (`stageMovePrompt`) — an order
   * dropping below Ready loses its installation appointment, and one
   * dropping below Awaiting Payment loses its payments. The ids of the
   * payments shown go with the request; the Worker refuses if there are more.
   *
   * The timeline is the ONLY place an order changes stage from this page
   * (the old Confirm / Reverse Confirmation / Mark Ready / Mark Installed
   * buttons were removed — Confirm was being pressed as if it were Save).
   * Moving forward past Sent IS confirming (the Worker stamps
   * `confirmed_at` and freezes prices); moving back below Awaiting Payment
   * IS reversing it. The prompt names that so the move is deliberate.
   *
   * Saves first, as Confirm did: the Worker freezes prices from the
   * SERVER rows, so edits still on screen must land before the move.
   */
  async function handleSetStatus(to: OrderStatus) {
    if (!id) return;
    const label = STAGES.find((s) => s.key === to)?.label ?? to;
    const toIdx = STAGES.findIndex((s) => s.key === to);
    const confirmIdx = STAGES.findIndex((s) => s.key === 'awaiting_payment');
    const backward = toIdx < curIdx;
    // Leaving draft forward is refused while anything is incomplete — say
    // so before the confirm prompt and the save, not after.
    if (!backward && toIdx >= STAGES.findIndex((s) => s.key === 'sent') && leaveDraftMessage) {
      toast.error(leaveDraftMessage);
      return;
    }
    const reversesConfirmation = backward && curIdx >= confirmIdx && toIdx < confirmIdx;
    const confirmsOrder = !backward && curIdx < confirmIdx && toIdx >= confirmIdx;
    const removedPayments = reversesConfirmation ? (existing?.payments ?? []) : [];
    const removedVisitDate = visitRemovedByMove(installAppt, to);
    const prompt = stageMovePrompt({
      label,
      backward,
      reversesConfirmation,
      confirmsOrder,
      removedVisitDate,
      removedPayments,
    });
    const ok = await askConfirm({
      ...prompt,
      message: <span className="whitespace-pre-line [overflow-wrap:anywhere]">{prompt.message}</span>,
    });
    if (!ok) return;
    if (!(await save())) return;
    try {
      await setStatusMut.mutateAsync({ id, to, removePayments: removedPayments.map((p) => p.id) });
      toast.success(`Status changed to ${label}.`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not change status.');
    }
  }

  /**
   * Copies this order into a new draft and opens it.
   *
   * The Worker duplicates from the DATABASE, so unsaved edits on screen
   * are not part of the copy — the confirm below says so rather than
   * silently dropping them.
   */
  async function handleDuplicateOrder() {
    if (!id) return;
    try {
      const copy = await duplicateMut.mutateAsync(id);
      toast.success(`Duplicated to ${copy.order_number}.`);
      // Hydration is keyed off the loaded order, so the editor must be
      // told to hydrate again for the copy it is about to show.
      setHydrated(false);
      setSavedSnapshot(null);
      navigate(orderPath(copy));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Duplicate failed.');
    }
  }

  async function handleDeleteOrder() {
    if (!id) return;
    const ok = await askConfirm({
      title: 'Delete this order permanently?',
      message:
        'Its line items, activity log, payments, change requests and installation visit ' +
        'are removed. The customer is kept.',
      confirmLabel: 'Delete order',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await deleteMut.mutateAsync(id);
      clearDraft(id);
      toast.success('Order deleted.');
      navigate(listPath);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Delete failed.');
    }
  }

  async function handleDeletePayment(paymentId: string) {
    if (!id) return;
    const ok = await askConfirm({
      title: 'Delete this payment?',
      message: 'This cannot be undone.',
      confirmLabel: 'Delete payment',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await deletePaymentMut.mutateAsync({ orderId: id, paymentId });
      toast.success('Payment deleted.');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not delete payment.');
    }
  }

  /** Opens the payment sheet with an empty amount. */
  function openPayment() {
    setPayAmount('');
    setPayDate(new Date());
    setPayNote('');
    setPayEtransferId(null);
    setPayClientKey(crypto.randomUUID());
    setSheet('payment');
  }

  /** Autofills the payment form from a pending e-Transfer (one tap). */
  function applyEtransfer(t: PendingEtransfer) {
    setPayAmount(t.amount.toFixed(2));
    setPayDate(t.received_at ? new Date(t.received_at) : new Date());
    setPayNote(
      `e-Transfer${t.sender ? ` from ${t.sender}` : ''}${t.reference_message ? ` — ${t.reference_message}` : ''
        }`.slice(0, 200)
    );
    setPayEtransferId(t.id);
    setPayClientKey(crypto.randomUUID());
  }

  /**
   * Records the sheet's payment. When the Worker answers
   * `possible_duplicate` (the same money is already on the order through
   * the other door: a hand-entered payment beside an e-Transfer, or the
   * reverse when applying a pending transfer), asks; on "Record it anyway" it resends the SAME submit — same
   * `client_key` — with `confirm_duplicate`, so a retry of it is still
   * recorded once. Cancel leaves the sheet open with nothing recorded.
   */
  async function submitPayment(confirmDuplicate = false) {
    if (!id) return;
    const amount = Number(payAmount);
    if (!Number.isFinite(amount) || amount <= 0) return toast.error('Enter a payment amount.');
    try {
      await paymentMut.mutateAsync({
        id,
        input: {
          amount,
          paid_on: toIso(payDate),
          note: payNote.trim(),
          etransfer_id: payEtransferId ?? undefined,
          client_key: payClientKey,
          ...(confirmDuplicate ? { confirm_duplicate: true } : {}),
        },
      });
      toast.success('Payment recorded.');
      setSheet('none');
      setPayAmount('');
      setPayNote('');
      setPayDate(new Date());
      setPayEtransferId(null);
      setPayClientKey(crypto.randomUUID());
    } catch (e) {
      if (!confirmDuplicate && e instanceof ApiError && e.code === POSSIBLE_DUPLICATE_CODE) {
        if (await askConfirm(duplicatePaymentConfirm(e.message))) await submitPayment(true);
        return;
      }
      toast.error(e instanceof Error ? e.message : 'Could not record payment.');
    }
  }

  /**
   * Opens the send-receipt confirmation sheet for one recorded payment.
   * Follows the send-estimate/invoice precedent for a missing customer
   * email (`openSend`): block here with a toast instead of opening the
   * sheet, since the receipt cannot be delivered anywhere.
   */
  function openReceipt(p: Payment) {
    if (!customer?.email) return toast.error('This customer has no email address.');
    setReceiptPayment(p);
    setReceiptMessage('');
    setSheet('receipt');
  }

  /**
   * Submits the send-receipt sheet. The Worker emails the branded
   * receipt (computing paid-to-date/balance itself), stamps
   * `receipt_sent_at`, and returns the refreshed order, so the row's
   * "Receipt sent" indicator updates from the cache. Server errors
   * (400 no email / 502 email service) surface as toasts, matching the
   * other send flows.
   */
  async function submitReceipt() {
    if (!id || !receiptPayment) return;
    if (!customer?.email) return toast.error('This customer has no email address.');
    try {
      await receiptMut.mutateAsync({
        orderId: id,
        paymentId: receiptPayment.id,
        message: receiptMessage.trim() || undefined,
      });
      toast.success(`Receipt sent to ${customer.email}.`);
      setSheet('none');
      setReceiptPayment(null);
      setReceiptMessage('');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not send the receipt.');
    }
  }

  /**
   * Opens the send-warranty sheet. Same missing-email precedent as
   * `openReceipt`: block with a toast rather than open a sheet whose
   * email has nowhere to go. The certificate can still be DOWNLOADED in
   * that case — that action is separate and needs no address.
   */
  function openWarranty() {
    if (!customer?.email) return toast.error('This customer has no email address.');
    setWarrantyMessage('');
    setSheet('warranty');
  }

  /**
   * Submits the send-warranty sheet. The Worker recomputes the balance,
   * renders the certificate from the snapshotted coverage start, emails
   * it as a PDF attachment, stamps `warranty_sent_at`, and returns the
   * refreshed order so the panel's "Warranty issued" marker updates from
   * the cache. Server errors (409 balance outstanding / 400 no email /
   * 502 email service) surface as toasts, like the other send flows.
   */
  async function submitWarranty() {
    if (!id) return;
    if (!customer?.email) return toast.error('This customer has no email address.');
    try {
      await warrantyMut.mutateAsync({ id, message: warrantyMessage.trim() || undefined });
      toast.success(`Warranty certificate sent to ${customer.email}.`);
      setSheet('none');
      setWarrantyMessage('');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not send the warranty certificate.');
    }
  }

  /**
   * Downloads the staff copy of the warranty certificate. Sends nothing,
   * so it stays available for a customer with no email on file.
   */
  async function handleDownloadWarranty() {
    if (!id) return;
    try {
      await downloadWarrantyPdf(id, existing?.order_number ?? 'order');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not download the certificate.');
    }
  }

  /**
   * Grants the customer's cancellation request. This REVERSES the
   * confirmation (awaiting_payment → sent), so it is gated behind a
   * confirm dialog like every other backward move, and the Worker
   * refuses it outright once a payment exists. No email is sent — the
   * customer's public page shows the estimate with its Confirm button
   * again, which speaks for itself.
   */
  async function handleAcceptCancel() {
    if (!id) return;
    const ok = await askConfirm({
      title: 'Cancel this confirmation?',
      message: 'The order goes back to Sent and the customer can confirm again.',
      confirmLabel: 'Cancel confirmation',
      cancelLabel: 'Keep it confirmed',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await resolveCancelMut.mutateAsync({ id, accept: true });
      toast.success('Cancellation accepted — order returned to Sent.');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not accept the request.');
    }
  }

  /**
   * Marks one customer change request handled.
   *
   * No confirmation prompt: this is a to-do tick, not a state change to
   * the order, and the row survives in the activity trail either way. A
   * 409 ("already resolved") reaches the toast verbatim, which is the
   * right message when a colleague closed it out in another tab.
   */
  async function handleResolveEditRequest(requestId: string) {
    if (!id) return;
    try {
      await resolveEditMut.mutateAsync({ id, requestId });
      toast.success('Change request resolved.');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not resolve the request.');
    }
  }

  /** Opens the deny sheet, where the optional explanation is written. */
  function openCancelDeny() {
    setCancelDenyMessage('');
    setSheet('cancelDeny');
  }

  /**
   * Denies the request. Unlike accepting, this DOES email the customer —
   * they asked for something and did not get it — so it goes through a
   * sheet offering an optional explanation. The Worker sends first and
   * clears the request second, so a 502 leaves the banner up for a retry
   * instead of dropping the request silently.
   */
  async function submitCancelDeny() {
    if (!id) return;
    try {
      await resolveCancelMut.mutateAsync({
        id,
        accept: false,
        message: cancelDenyMessage.trim() || undefined,
      });
      toast.success(
        customer?.email ? `Request denied — ${customer.email} notified.` : 'Request denied.'
      );
      setSheet('none');
      setCancelDenyMessage('');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not deny the request.');
    }
  }

  async function handlePdf() {
    if (leaveDraftMessage) return toast.error(leaveDraftMessage);
    const savedId = id ?? (await save());
    if (!savedId) return;
    try {
      await downloadOrderPdf(savedId, existing?.order_number ?? 'order');
      toast.success(`${docLabel} downloaded.`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'PDF failed.');
    }
  }

  /**
   * Opens the customer's own page in a new tab, exactly as they see it.
   *
   * The tab is opened SYNCHRONOUSLY and filled in afterwards: popup
   * blockers reject a `window.open` that happens after an `await`, and
   * the token may still need minting. `?preview=1` tells `CustomerView`
   * to render a draft, disable every mutating control, and skip the
   * "customer opened this" ping.
   *
   * An incomplete draft is refused with {@link leaveDraftMessage}, like
   * the PDF: the customer page would render its unfinished lines at $0
   * with a partial total.
   */
  async function handleCustomerView() {
    if (leaveDraftMessage) return toast.error(leaveDraftMessage);
    if (!id) return;
    const tab = window.open('', '_blank');
    try {
      const { public_token } = await publicTokenMut.mutateAsync(id);
      const url = `/customer/${public_token}?preview=1`;
      if (tab) tab.location.href = url;
      // Blocker refused the tab — fall back to a fresh open rather than
      // leaving the click with no visible effect.
      else window.open(url, '_blank');
    } catch (e) {
      tab?.close();
      toast.error(e instanceof Error ? e.message : 'Could not open the customer view.');
    }
  }

  // ── Render ──────────────────────────────────────────────────────
  if (id && loadingExisting) {
    return (
      <div className="min-h-screen bg-surface-muted">
        <PageHeader title="Order" backTo="/" />
        <p className="p-4 text-text-muted">Loading…</p>
      </div>
    );
  }
  if (id && loadError) {
    return (
      <div className="min-h-screen bg-surface-muted">
        <PageHeader title="Order" backTo="/" />
        <p className="p-4 text-danger">{loadError.message}</p>
      </div>
    );
  }

  /** Shared discount control (mobile totals card + desktop rail). */
  const discountControl = (
    <div className="flex items-center justify-between gap-2">
      <span className="text-13px text-text-secondary">Discount</span>
      <span className="flex items-center gap-2">
        <span className="flex rounded-sm bg-surface-sunken p-0.5">
          {(['fixed', 'percent'] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setDiscountType(t)}
              className={`h-9 min-h-9 rounded-sm px-3 text-xs font-semibold ${discountType === t ? 'bg-surface text-text-primary shadow-sm' : 'text-text-muted'
                }`}
            >
              {t === 'fixed' ? '$' : '%'}
            </button>
          ))}
        </span>
        <input
          inputMode="decimal"
          value={discountValue}
          onChange={(e) => setDiscountValue(e.target.value)}
          placeholder="0"
          className="h-9 min-h-9 w-20 rounded-md border border-border-input bg-surface px-2 text-right font-mono text-13px"
          aria-label="Discount value"
        />
      </span>
    </div>
  );

  /**
   * Opens the internal fabric breakdown. Rendered above the discount
   * control at both breakpoints, and defined once for the same reason
   * `discountControl` is: two copies of this JSX would drift. The DIALOG
   * itself is rendered exactly once, further down beside the other
   * overlays — two would stack on top of each other when open.
   */
  const materialUsageTrigger = (
    <MaterialUsageTrigger summary={materialUsage} onOpen={() => setMaterialUsageOpen(true)} />
  );

  /**
   * Dismisses the order-total notice until the total moves or the order
   * is next saved.
   *
   * Hides it locally first (by the exact change on screen — see
   * {@link dismissedTotal}) and writes second. The Worker records the
   * SAVED total as acknowledged, which is what keeps the notice quiet
   * across a reload when there is no unsaved edit; it reads that figure
   * itself, so there is nothing to send. A failed write puts the notice
   * back and says why.
   */
  function dismissTotalNotice(change: QuotedPriceChange) {
    if (!id) return;
    setDismissedTotal(change);
    dismissNoticeMut.mutate(
      { id },
      {
        onError: (e) => {
          setDismissedTotal(null);
          toast.error(e instanceof Error ? e.message : 'Could not dismiss the notice.');
        },
      }
    );
  }

  /** Shared totals rows (subtotal → discount → taxable → HST → total). */
  const totalsRows = (
    <>
      <div className="flex justify-between">
        <span className="text-13px text-text-secondary">Subtotal</span>
        <span className="font-mono text-13px text-text-primary">${totals.subtotal.toFixed(2)}</span>
      </div>
      {totals.discount_amount > 0 && (
        <>
          <div className="flex justify-between text-text-muted">
            <span className="text-13px">Discount applied</span>
            <span className="font-mono text-13px">−${totals.discount_amount.toFixed(2)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-13px text-text-secondary">Taxable amount</span>
            <span className="font-mono text-13px text-text-primary">
              ${totals.taxable_amount.toFixed(2)}
            </span>
          </div>
        </>
      )}
      <div className="flex justify-between">
        <span className="text-13px text-text-secondary">
          HST 13%
          {company?.hst_number && (
            <span className="ml-1 text-10px text-text-muted">HST# {company.hst_number}</span>
          )}
        </span>
        <span className="font-mono text-13px text-text-primary">${totals.tax_amount.toFixed(2)}</span>
      </div>
      <div className="flex items-baseline justify-between border-t border-border-light pt-2.5">
        <span className="text-sm font-semibold text-text-primary">Total</span>
        <span className="font-mono text-xl font-semibold text-text-primary">
          ${totals.total.toFixed(2)}
        </span>
      </div>
      {incompleteVisible > 0 && (
        <p className="text-12px font-medium text-amber-700">
          Total excludes {incompleteVisible} incomplete item{incompleteVisible === 1 ? '' : 's'}
        </p>
      )}
      {/*
        Under the total, in both hosts that render these rows: what the
        customer was last sent, whenever it is no longer what they would
        be sent now. Renders nothing otherwise.
      */}
      <PriceUpdateNotice
        change={sameChange(dismissedTotal, totalChange) ? null : totalChange}
        label="Order total"
        onDismiss={totalChange ? () => dismissTotalNotice(totalChange) : undefined}
      />
    </>
  );

  /**
   * Warranty strip inside the Payments panel, shown ONLY once the
   * balance is settled — the warranty does not exist before then, and an
   * always-visible disabled control would just raise questions on every
   * part-paid order.
   *
   * The certificate is emailed automatically the moment a payment clears
   * the balance, so these are recovery actions: the caption says so, to
   * stop a consultant sending a duplicate out of uncertainty. Send is
   * disabled without a customer email (nothing to deliver to); Download
   * never is, because it delivers nothing.
   */
  const warrantyStrip = postConfirm && balance <= 0.005 && (
    <div className="mt-2 flex flex-col gap-1.5 border-t border-border-light pt-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-13px font-semibold text-text-primary">Warranty</span>
        {existing?.warranty_sent_at ? (
          <span className="text-11px text-success" title="Warranty certificate emailed">
            ✓ Issued {new Date(existing.warranty_sent_at).toLocaleDateString()}
          </span>
        ) : (
          <span className="text-11px text-text-muted">Not sent yet</span>
        )}
      </div>
      <p className="text-11px leading-snug text-text-muted">
        The certificate is emailed automatically when the balance clears — 10 years on
        products; motorization-related products are excluded.
      </p>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={openWarranty}
          disabled={warrantyMut.isPending || !customer?.email}
          title={customer?.email ? undefined : 'This customer has no email address.'}
          className="flex h-9 flex-1 items-center justify-center rounded-sm border border-border-light text-12px font-semibold text-text-primary hover:bg-surface-sunken disabled:opacity-40"
        >
          {existing?.warranty_sent_at ? 'Resend warranty' : 'Send warranty'}
        </button>
        <button
          type="button"
          onClick={handleDownloadWarranty}
          className="flex h-9 flex-1 items-center justify-center rounded-sm border border-border-light text-12px font-semibold text-text-primary hover:bg-surface-sunken"
        >
          Download
        </button>
      </div>
    </div>
  );

  /**
   * Payments + balance panel (confirmed orders only) — the body of the
   * Payments section.
   *
   * Lists the ledger the way it is stored — order total, then ONE row
   * per recorded payment (date · note, amount, send/resend receipt,
   * delete), then amount paid and the balance — and owns the "Record
   * Payment" button, which
   * opens the payment sheet. That button used to live in the sticky
   * action bar / pricing rail; it sits in the panel body so the action
   * is next to the numbers it changes. Rendered at every
   * post-confirmation stage, which is exactly where the old action was
   * offered, so no stage lost the ability to record a payment.
   */
  const paymentsPanel = postConfirm && (
    <section className="flex flex-col gap-2 rounded-xl border border-border-light bg-surface p-4 shadow-md">
      <div className="mb-1 flex items-center gap-2.5">
        <SectionIcon
          accent={status === 'awaiting_payment' ? 'warning' : 'success'}
          d="M2 8h20 M4 5h16a2 2 0 012 2v10a2 2 0 01-2 2H4a2 2 0 01-2-2V7a2 2 0 012-2z M6 15h4"
        />
        <h3 className="flex-1 text-15px font-bold text-text-primary">Balance &amp; ledger</h3>
        <StatusBadge status={status} />
      </div>
      <div className="flex justify-between">
        <span className="text-13px text-text-secondary">Order total</span>
        <span className="font-mono text-13px text-text-primary">${orderTotal.toFixed(2)}</span>
      </div>
      {(existing?.payments ?? []).map((p) => (
        <div key={p.id} className="flex items-center justify-between gap-2 text-text-muted">
          <span className="min-w-0 flex-1 truncate text-13px">
            {p.paid_on}
            {p.note ? ` · ${p.note}` : ''}
            {p.receipt_sent_at && (
              <span className="text-11px" title="Receipt sent"> · ✓ Receipt sent</span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <span className="font-mono text-13px">−${Number(p.amount).toFixed(2)}</span>
            <button
              type="button"
              onClick={() => openReceipt(p)}
              disabled={receiptMut.isPending}
              title={p.receipt_sent_at ? 'Resend receipt' : 'Send receipt'}
              aria-label={`${p.receipt_sent_at ? 'Resend' : 'Send'} receipt for payment of $${Number(p.amount).toFixed(2)}`}
              className="flex h-6 w-6 items-center justify-center rounded-sm text-text-muted hover:bg-surface-sunken hover:text-brand-600 disabled:opacity-40"
            >
              {/*
                Receipt glyph: a slip of paper with a torn (zig-zag) bottom
                edge and two item lines. Reads as "receipt" where the old
                envelope read as "email" — the action mails a receipt, but
                the thing being sent is what the icon should say.
              */}
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path
                  d="M5 21V4a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v17l-2.33-1.4-2.33 1.4-2.33-1.4-2.34 1.4-2.33-1.4-2.33 1.4Z"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path d="M9 8h6M9 12h4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              </svg>
            </button>
            <button
              type="button"
              onClick={() => handleDeletePayment(p.id)}
              disabled={deletePaymentMut.isPending}
              title="Delete payment"
              aria-label={`Delete payment of $${Number(p.amount).toFixed(2)}`}
              className="flex h-6 w-6 items-center justify-center rounded-sm text-text-muted hover:bg-surface-sunken hover:text-danger disabled:opacity-40"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m2 0v14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V6h12Z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          </span>
        </div>
      ))}
      <div className="flex justify-between">
        <span className="text-13px text-text-secondary">Amount paid</span>
        <span className="font-mono text-13px text-text-primary">${amountPaid.toFixed(2)}</span>
      </div>
      <div className="flex items-baseline justify-between border-t border-border-light pt-2.5">
        <span className="text-sm font-semibold text-text-primary">Balance due</span>
        <span
          className={`font-mono text-xl font-semibold ${balance <= 0 ? 'text-success' : 'text-text-primary'}`}
        >
          ${balance.toFixed(2)}
        </span>
      </div>
      <button
        type="button"
        onClick={openPayment}
        disabled={paymentMut.isPending}
        className="mt-1 flex h-11 w-full items-center justify-center gap-2 rounded-sm bg-brand-600 text-13px font-semibold text-white hover:bg-brand-700 disabled:opacity-40"
      >
        {ICONS.payment}
        Record Payment
      </button>
      {warrantyStrip}
    </section>
  );

  /**
   * Red warning shown above the Progress card while the customer has an
   * open cancellation request (raised from their public page; it changes
   * no status by itself).
   *
   * Red is deliberate — this is the one thing on the page that needs an
   * answer before anything else proceeds. The customer's own page shows
   * the same request in a neutral style, where red would read as an
   * error rather than a call to act.
   *
   * Accept cancellation reverses the confirmation; Deny request keeps it
   * and emails the customer. Neither is labelled "Confirm", which on this
   * page means confirming the order: the opposite. Both are disabled
   * together while either call is in flight.
   */
  const cancelRequestBanner = existing?.cancel_requested_at && (
    <section className="rounded-xl border border-danger/30 bg-danger-tint p-4 shadow-md">
      <div className="mb-1 flex items-center gap-2.5">
        <SectionIcon
          accent="danger"
          d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z M12 9v4 M12 17h.01"
        />
        <h2 className="text-15px font-bold text-danger">Cancellation requested</h2>
      </div>
      <p className="text-13px text-text-secondary">
        The customer asked to cancel their confirmation on{' '}
        {new Date(existing.cancel_requested_at).toLocaleDateString()}.
      </p>
      {existing.cancel_request_note?.trim() && (
        <p className="mt-2 rounded-sm bg-surface p-2.5 text-13px break-words whitespace-pre-wrap text-text-secondary">
          {existing.cancel_request_note.trim()}
        </p>
      )}
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={handleAcceptCancel}
          disabled={resolveCancelMut.isPending}
          className="h-10 flex-1 rounded-sm bg-danger text-13px font-semibold text-white hover:opacity-90 disabled:opacity-40"
        >
          Accept cancellation
        </button>
        <button
          type="button"
          onClick={openCancelDeny}
          disabled={resolveCancelMut.isPending}
          className="h-10 flex-1 rounded-md border border-border-input bg-surface text-13px font-medium text-text-secondary hover:bg-surface-sunken disabled:opacity-40"
        >
          Deny request
        </button>
      </div>
    </section>
  );

  /**
   * Progress timeline; every stage but the current one is a manual move.
   * A function rather than a JSX constant so the stage's action buttons
   * (built later by `stageActions`) can sit in the same card as the
   * timeline they advance, instead of in a second card below it.
   *
   * @param footer The stage action strip, or null when the stage has none.
   */
  const renderTimelineCard = (footer: ReactNode) => id && existing && (
    <section className="rounded-xl border border-border-light bg-surface p-4 shadow-md">
      <div className="mb-3 flex items-center gap-2.5">
        <SectionIcon
          accent={status === 'expired' ? 'danger' : 'scheduled'}
          d="M12 22a10 10 0 100-20 10 10 0 000 20z M12 6v6l4 2"
        />
        <h2 className="flex-1 text-15px font-bold text-text-primary">Progress</h2>
        {status === 'expired' && <StatusBadge status="expired" />}
      </div>
      {/*
        Equal-width grid tracks (NOT flex): a flex item's automatic
        minimum size is its longest word, so on a narrow phone the six
        stage labels ("Awaiting", "Progress", …) forced this row — and
        with it the whole page — wider than the screen. `minmax(0, 1fr)`
        tracks stay inside the card no matter how long a label is.
      */}
      <ol
        className="grid items-start gap-1"
        style={{ gridTemplateColumns: `repeat(${STAGES.length}, minmax(0, 1fr))` }}
      >
        {STAGES.map((stage, i) => {
          const done = i < curIdx;
          const current = i === curIdx && status !== 'expired';
          return (
            <li key={stage.key} className="flex min-w-0 flex-col items-center gap-1.5">
              <div className="flex w-full items-center">
                <span className={`h-0.5 flex-1 ${i === 0 ? 'invisible' : done || current ? 'bg-brand-600' : 'bg-border'}`} />
                <span
                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-11px font-semibold ${current
                    ? 'bg-brand-600 text-white'
                    : done
                      ? 'bg-brand-100 text-brand-600'
                      : 'bg-surface-sunken text-text-muted'
                    }`}
                >
                  {done ? '✓' : i + 1}
                </span>
                <span className={`h-0.5 flex-1 ${i === STAGES.length - 1 ? 'invisible' : i < curIdx ? 'bg-brand-600' : 'bg-border'}`} />
              </div>
              <span className={`w-full break-words text-center text-10px leading-tight ${current ? 'font-semibold text-text-primary' : 'text-text-muted'}`}>
                {stage.label}
              </span>
              {i !== curIdx ? (
                <button
                  type="button"
                  onClick={() => handleSetStatus(stage.key)}
                  disabled={setStatusMut.isPending || saving}
                  title={i < curIdx ? `Move back to ${stage.label}` : `Move to ${stage.label}`}
                  aria-label={i < curIdx ? `Move back to ${stage.label}` : `Move to ${stage.label}`}
                  className={`flex h-11 w-full items-center justify-center rounded-sm text-text-muted hover:bg-surface-sunken disabled:opacity-40 ${i < curIdx ? 'hover:text-brand-600' : 'hover:text-success'
                    }`}
                >
                  {i < curIdx ? (
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M9 7 4 12l5 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                      <path d="M4 12h11a5 5 0 0 1 0 10h-2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : (
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M20 6 9 17l-5-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  )}
                </button>
              ) : (
                <span className="h-11" aria-hidden="true" />
              )}
            </li>
          );
        })}
      </ol>
      {footer}
    </section>
  );

  /**
   * Builds the status-aware action set consumed by both layouts.
   *
   * `primary` is the single key action for the current stage; it is null
   * at every stage now. Save used to be pushed into this slot (after
   * staff pressed Confirm believing it was Save), but in this layout Save
   * already lives in the pricing panel footer (the mobile bottom bar
   * below xl). Stage moves happen ONLY on the Progress timeline
   * (`handleSetStatus`) — moving to Awaiting Payment is the confirmation,
   * moving back to Sent reverses it, moving to Ready marks it ready — and
   * the installation actions live in the Installation card.
   * `secondary` render under the Progress timeline. Send, Download and
   * Customer View live in the section rail (the header's actions menu
   * below xl); Record Payment lives in the Payments section; Cut Sheet
   * and Labels live in the Manufacturer section.
   * The Present to Customer action is included at EVERY stage: it opens
   * the app's one read-only order view, which serves both the customer
   * conversation and the consultant's itemised read.
   */
  const stageActions = (): {
    primary: StageAction | null;
    secondary: StageAction[];
  } => {
    const present: StageAction = {
      key: 'present',
      icon: ICONS.present,
      label: 'Present to Customer',
      onClick: handlePresent,
      disabled: !canAct || !customer || items.length === 0,
    };

    // Before Draft (unsaved) — nothing here; Save is in the pricing panel.
    if (!id) return { primary: null, secondary: [] };

    // Every saved stage — draft through installed, and expired — carries
    // only Present. Payments are recorded from the Payments section; the
    // installation proposal and Mark Installed live in the Installation
    // card; the cut sheet and labels in the Manufacturer section.
    return { primary: null, secondary: [present] };
  };

  const { primary: stagePrimary, secondary: stageSecondary } = stageActions();

  /**
   * The stage's lifecycle buttons, as the footer of the Progress card:
   * the primary action filled (full width on a phone), the rest outlined,
   * wrapping instead of overflowing. Null when the stage has none (an
   * unsaved order), so the card keeps no empty strip.
   */
  const stageActionStrip = (stagePrimary || stageSecondary.length > 0) && (
    <div className="mt-4 flex flex-wrap gap-2 border-t border-border-light pt-3.5">
      {stagePrimary && (
        <button
          type="button"
          onClick={stagePrimary.onClick}
          disabled={stagePrimary.disabled}
          className="inline-flex h-10 items-center justify-center gap-2 rounded-sm bg-brand-600 px-4 text-13px font-semibold text-white hover:bg-brand-700 disabled:opacity-40 max-sm:w-full"
        >
          {stagePrimary.icon}
          {stagePrimary.label}
        </button>
      )}
      {stageSecondary.map((a) => (
        <button
          key={a.key}
          type="button"
          onClick={a.onClick}
          disabled={a.disabled}
          className={`inline-flex h-10 min-w-0 flex-1 items-center justify-center gap-2 rounded-sm border border-border-input bg-surface px-3 text-13px font-medium hover:bg-surface-sunken disabled:opacity-40 sm:flex-none ${a.tone ?? 'text-text-secondary'}`}
        >
          {a.icon}
          <span className="truncate">{a.label}</span>
        </button>
      ))}
    </div>
  );

  const sendBusy = sendInvoiceMut.isPending;
  const sendDisabled = sendBusy || saving || !customer || (!isInvoice && items.length === 0);

  /**
   * Send, labelled for what it actually opens.
   *
   * On an estimate that is "Send Estimates" at every status, matching the
   * picker dialog's own title: the action is customer-scoped, so it offers
   * this customer's whole live set regardless of where THIS order stands.
   * It used to read "Resend Estimate" once the order was `sent`, which
   * described the per-order `POST /orders/:id/send` that no longer exists
   * and promised a single-order resend the picker does not perform.
   */
  const sendAction: OrderNavAction = {
    key: 'send',
    icon: ICONS.send,
    label: sendBusy ? 'Sending…' : isInvoice ? 'Send Invoice' : 'Send Estimates',
    onClick: () => void openSend(),
    disabled: sendDisabled,
    variant: 'primary',
  };

  /**
   * Whether the Send action is offered. A confirmed order sends its invoice,
   * so Send stays; an `expired` estimate loses it, because Send on an estimate
   * now opens the multi-estimate picker, which only offers live estimates.
   * Reviving the estimate through its expiry date brings the button back.
   *
   * Status is not the whole story: a DRAFT whose expiry date has passed is
   * still `draft`, so it passes this test and keeps the button. That case is
   * caught in `openSend` by {@link estimateLapsed}, which refuses with the
   * reason rather than leaving a button that cannot explain itself.
   */
  const showSend = isInvoice || status !== 'expired';

  /**
   * Document actions above the section list: Send (the one filled
   * button, absent per {@link showSend}), Download and Customer View.
   * Customer View needs a saved row to mint its capability token against,
   * so it is disabled until then. The same list feeds the rail (xl+) and
   * the header menu (below xl).
   */
  const topNavActions: OrderNavAction[] = [
    ...(showSend ? [sendAction] : []),
    {
      key: 'download',
      icon: ICONS.download,
      label: `Download ${docLabel}`,
      onClick: () => void handlePdf(),
      disabled: (!id && !customer) || saving,
    },
    {
      key: 'customer-view',
      icon: ICONS.customerView,
      label: 'Customer View',
      title: 'Open the page the customer sees',
      onClick: () => void handleCustomerView(),
      disabled: !id || saving || publicTokenMut.isPending,
    },
  ];

  /**
   * Copy and destructive actions below the section list, apart from Send.
   * Both need a saved order: the Worker duplicates from the database, not
   * from the screen, and an unsaved order has nothing to delete.
   */
  const bottomNavActions: OrderNavAction[] = id
    ? [
      {
        key: 'duplicate',
        icon: ICONS.duplicate,
        label: duplicateMut.isPending ? 'Duplicating…' : 'Duplicate',
        title: 'Create a new draft order with the same customer and items',
        onClick: () => void handleDuplicateOrder(),
        disabled: duplicateMut.isPending || saving,
      },
      {
        key: 'delete',
        icon: ICONS.trash,
        label: deleteMut.isPending ? 'Deleting…' : 'Delete Order',
        onClick: () => void handleDeleteOrder(),
        disabled: deleteMut.isPending,
        variant: 'danger',
      },
    ]
    : [];

  // Section-menu markers: what in each section is waiting on someone.
  // An open cancellation outranks open edit requests on Order Details,
  // matching the banners' own order inside that section.
  const openEditRequestCount = (editRequests ?? []).filter((r) => !r.resolved_at).length;
  const sectionBadges: Partial<Record<OrderSectionId, OrderSectionBadge>> = {
    details: existing?.cancel_requested_at
      ? { tone: 'danger' }
      : openEditRequestCount > 0
        ? { text: String(openEditRequestCount), tone: 'warning' }
        : undefined,
    items: items.length > 0 ? { text: String(items.length), tone: 'neutral' } : undefined,
    payments: postConfirm && balance > 0.005 ? { tone: 'warning' } : undefined,
    appointments:
      installAppt?.status === 'change_requested'
        ? { tone: 'danger' }
        : installAppt?.status === 'proposed'
          ? { tone: 'warning' }
          : undefined,
  };

  /** Order identity at the top of the expanded rail. */
  const railSummary = (
    <div className="flex flex-col items-start gap-1">
      <StatusBadge status={status} />
      <p className="w-full truncate text-13px font-semibold text-text-primary">
        {customer ? displayName(customer) : 'No customer yet'}
      </p>
      <p className="text-12px text-text-muted">{format(orderDate, 'MMM d, yyyy')}</p>
    </div>
  );

  /** Green Save, shared by the pricing panel footer and the mobile bar. */
  const saveButtonCls =
    'inline-flex items-center justify-center gap-2 rounded-sm bg-success text-sm font-semibold text-white hover:bg-success/90 disabled:opacity-40';

  /** Outlined add-item button for the Items section toolbar. */
  const addBtnCls =
    'inline-flex h-9 items-center justify-center gap-1.5 rounded-md border border-border-input bg-surface px-3 text-13px font-medium text-text-secondary hover:bg-surface-sunken max-sm:flex-1';

  /** Totals card for the Items section wherever the pricing panel is not showing them. */
  const inlineTotalsCard = (
    <section
      className={`flex flex-col gap-2 rounded-xl border border-border-light bg-surface p-4 shadow-md ${pricingCollapsed ? '' : 'xl:hidden'}`}
    >
      {materialUsageTrigger}
      {discountControl}
      {totalsRows}
    </section>
  );

  /** Header-row buttons for the current section (right of its title). */
  const sectionToolbar: ReactNode =
    section === 'items' ? (
      <>
        <button type="button" onClick={addBlind} className={`${addBtnCls} border-brand-600/40 text-brand-600`}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
          Blind
        </button>
        {/* Bulk add: one shared config per blind type, many measurement
            rows under it — the fast path for a room of the SAME type. */}
        <button type="button" onClick={() => setSheet('bulkAdd')} className={addBtnCls}>
          Bulk Add
        </button>
        <button type="button" onClick={() => setSheet('preset')} className={addBtnCls}>
          + Preset
        </button>
        <button type="button" onClick={addCustom} className={addBtnCls}>
          + Custom
        </button>
      </>
    ) : null;

  /** The Items section: bulk toolbar + rows, then totals where the panel is hidden. */
  const itemsView = (
    <>
      {existing && (
        <RevisionBanner
          order={existing}
          onSendUpdate={canSendUpdate(existing.status) ? () => void openSend() : undefined}
          onRestore={canRestoreRevision(existing.status) ? (r) => void handleRestore(r) : undefined}
          restoringId={restoreRequest?.id ?? null}
          restoredRev={restoreFrom && !restoreFrom.dismissed ? restoreFrom.rev_no : null}
          onDismissRestored={() => setRestoreFrom((r) => r && { ...r, dismissed: true })}
        />
      )}
      {items.length === 0 ? (
        <section className="rounded-xl border border-dashed border-border-input bg-surface p-6 text-center">
          <p className="text-13px text-text-muted">No items yet.</p>
          <button
            type="button"
            onClick={addBlind}
            className="mt-3 inline-flex h-10 items-center gap-2 rounded-sm bg-brand-600 px-4 text-13px font-semibold text-white hover:bg-brand-700"
          >
            Add Standard Blind
          </button>
        </section>
      ) : (
        <section className="overflow-hidden rounded-xl border border-border-light bg-surface shadow-md">
          {(() => {
            // Bulk edit needs blinds, and its OPTION dropdowns need a
            // single blind type to scope to — but a selection without
            // one is no longer refused: the popup asks for the type
            // and unifies the rows onto it. Only a non-blind row
            // still blocks. The button says which of the two the
            // selection is in rather than just greying out.
            const bulkSelection = bulkEditSelection(items, selected);
            const canBulkEdit = bulkSelection.ok;
            const bulkEditHint = bulkSelection.ok
              ? bulkSelection.blindsType
                ? `Edit material and options for the selected ${bulkSelection.blindsType} items`
                : bulkSelection.mixed
                  ? 'Move the selected blinds onto one type, or edit their colour'
                  : 'Set a blind type on the selected blinds and edit its options'
              : bulkSelection.reason === 'empty'
                ? 'Select blind items to bulk edit'
                : 'Bulk edit is only available for blind items';
            // The same verdict in a few words, for the count line.
            const bulkCountNote = !bulkSelection.ok
              ? 'not all blinds'
              : bulkSelection.blindsType
                ? bulkSelection.blindsType
                : bulkSelection.mixed
                  ? 'mixed blind types'
                  : 'no blind type yet';
            const canBulkDelete = selected.size > 0;
            return (
              <div className="flex items-center gap-2 border-b border-border-light px-3 py-2">
                <input
                  type="checkbox"
                  checked={items.length > 0 && selected.size === items.length}
                  ref={(el) => {
                    if (el) el.indeterminate = selected.size > 0 && selected.size < items.length;
                  }}
                  onChange={toggleAll}
                  aria-label="Select all items"
                  className="h-4 w-4 rounded-sm accent-brand-600"
                />
                {/* The reason bulk edit is unavailable rides on the count
                    line as well as the button's `title`: a phone has no
                    hover, so a tooltip alone would explain nothing. */}
                <span className="min-w-0 flex-1 truncate text-12px text-text-muted">
                  {selected.size === 0
                    ? `${items.length} item${items.length !== 1 ? 's' : ''}`
                    : `${selected.size} selected · ${bulkCountNote}`}
                </span>
                <button
                  type="button"
                  onClick={openBulkEdit}
                  disabled={!canBulkEdit}
                  title={bulkEditHint}
                  className="flex h-8 items-center gap-1.5 rounded-md border border-border-input px-2.5 text-12px font-medium text-text-secondary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  Edit
                </button>
                <button
                  type="button"
                  onClick={handleBulkDelete}
                  disabled={!canBulkDelete}
                  className="flex h-8 items-center gap-1.5 rounded-md border border-border-input px-2.5 text-12px font-medium text-text-secondary hover:bg-surface-sunken hover:text-danger disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m2 0v14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V6h12Z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  Delete
                </button>
              </div>
            );
          })()}

          <LineItemList
            items={items}
            catalogs={catalogs}
            readOnly={readOnly}
            isDraft={status === 'draft'}
            postConfirm={postConfirm}
            selected={selected}
            onToggleSelect={toggleSelect}
            onToggleHidden={toggleHidden}
            onEdit={openEdit}
            onDuplicate={duplicateItem}
            onDelete={(key) => setPendingDelete([key])}
            onMove={moveItem}
            onReorder={reorderItems}
          />
        </section>
      )}
      {inlineTotalsCard}
    </>
  );

  /**
   * Middle-column body for the selected section. Only the selected one is
   * mounted; every piece of editor state lives in this component, so
   * nothing typed is lost when the consultant switches sections.
   */
  const sectionBody: ReactNode = (() => {
    switch (section) {
      case 'details':
        return (
          <>
            {/* Open cancellation request — needs an answer before anything else */}
            {cancelRequestBanner}
            <ReturnedTransfersCard
              transfers={transfersReturnedFrom(pendingEtransfersQ.data, id, status)}
              onRecord={(t) => {
                openPayment();
                applyEtransfer(t);
              }}
            />
            {/* Customer change requests: read before the order is edited.
                Resolving one is not an edit, so it sits outside the fieldset. */}
            <EditRequestsCard
              requests={editRequests ?? []}
              onResolve={(requestId) => void handleResolveEditRequest(requestId)}
              resolvingId={resolveEditMut.isPending ? resolveEditMut.variables.requestId : null}
            />
            {renderTimelineCard(stageActionStrip)}
            <fieldset disabled={readOnly} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
              <CustomerCard
                customer={customer}
                onPick={() => setSheet('customer')}
                onEdit={() => setEditingCustomer(true)}
                readOnly={readOnly}
              />
              <OrderTitleCard value={title} onChange={setTitle} />
              <OrderDatesCard
                orderDate={orderDate}
                onOrderDate={setOrderDate}
                expiryDate={expiryDate}
                onExpiryDate={(d) => {
                  setExpiryDate(d);
                  setExpiryManual(true);
                  setExpiryPreset(null);
                }}
                expiryPreset={expiryPreset}
                onExpiryPreset={(preset) => {
                  setExpiryPreset(preset);
                  setExpiryManual(true);
                }}
                orderNumber={existing?.order_number ?? null}
              />
            </fieldset>
          </>
        );
      case 'items':
        return (
          <fieldset disabled={readOnly} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
            {itemsView}
          </fieldset>
        );
      case 'payments':
        return (
          paymentsPanel || (
            <section className="rounded-xl border border-border-light bg-surface p-6 text-center text-13px text-text-muted shadow-md">
              Payments can be recorded once the customer confirms the order.
            </section>
          )
        );
      case 'appointments':
        return (
          <>
            {id && (
              <InstallationSection
                orderId={id}
                orderStatus={status}
                customerEmail={customer?.email}
                sheetOpen={installSheetOpen}
                onOpenSheet={() => setInstallSheetOpen(true)}
                onCloseSheet={() => setInstallSheetOpen(false)}
              />
            )}
            {status !== 'ready' && status !== 'installed' && (
              <p className="rounded-xl border border-border-light bg-surface px-4 py-3 text-13px text-text-muted shadow-md">
                An installation can be proposed once the order is marked Ready.
              </p>
            )}
            <CustomerAppointmentsCard customerId={customer?.id} />
          </>
        );
      case 'manufacturer':
        return (
          <section className="flex flex-col gap-3 rounded-xl border border-border-light bg-surface p-4 shadow-md">
            <p className="text-13px text-text-muted">
              Workshop paperwork for this order. Each opens in a new tab and reads the SAVED
              order — save first if you have changed items.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => window.open(existing ? orderPath(existing, 'manufacturer') : `/orders/${id}/manufacturer`, '_blank', 'noopener')}
                className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-sm border border-border-input bg-surface px-4 text-13px font-medium text-text-secondary hover:bg-surface-sunken sm:flex-none"
              >
                {ICONS.manufacturer}
                Cut Sheet
              </button>
              <button
                type="button"
                onClick={() => window.open(existing ? orderPath(existing, 'labels') : `/orders/${id}/labels`, '_blank', 'noopener')}
                className="inline-flex h-10 flex-1 items-center justify-center gap-2 rounded-sm border border-border-input bg-surface px-4 text-13px font-medium text-text-secondary hover:bg-surface-sunken sm:flex-none"
              >
                {ICONS.labels}
                Labels
              </button>
            </div>
            {materialUsageTrigger}
          </section>
        );
      case 'logs':
        return id ? <OrderActivityLog orderId={id} /> : null;
    }
  })();

  const sectionLabel = ORDER_SECTIONS.find((s) => s.id === section)?.label ?? 'Order Details';

  /** Offset shared by both sticky side columns: below the head block, plus the grid's top gap. */
  const sideStickyCls =
    'sticky top-[calc(var(--order-head-h,4rem)+1.5rem)] max-h-[calc(100dvh-var(--order-head-h,4rem)-3rem)]';

  return (
    // Bottom padding is the measured height of the fixed action bar
    // (`--action-bar-h`, published above), falling back to 10rem until
    // the first measurement lands. `overflow-x-clip` is a guard against
    // a future child overflowing, not a fix for one.
    // `--page-max` is set HERE so the sticky head, the grid and the fixed
    // action bar all inherit one track. 1480px holds the section rail,
    // the middle column and the pricing panel; past that the whole block
    // centres in whatever room the nav rail leaves.
    <div className="min-h-screen overflow-x-clip bg-surface-muted pb-[var(--action-bar-h,10rem)] [--page-max:1480px] xl:pb-8">
      {/*
        Sticky head: the page header plus, below xl, the section tab
        strip. Its measured height is published as `--order-head-h`
        because both side columns stick BELOW it — the header's real
        height changes with the title's line count and the `lg` type step.
      */}
      <div ref={setStickyHead} className="sticky top-0 z-20 bg-surface-muted">
        <PageHeader
          title={id ? existing?.order_number ?? 'Order' : 'New Order'}
          titleAdornment={id ? <CustomerViewedEye order={existing} /> : undefined}
          backTo={listPath}
          right={
            <span className="flex items-center gap-2">
              <span className="hidden sm:inline-flex xl:hidden">
                <StatusBadge status={status} />
              </span>
              <OrderActionsMenu topActions={topNavActions} bottomActions={bottomNavActions} />
            </span>
          }
        />
        <OrderSectionTabs
          active={section}
          isSaved={Boolean(id)}
          onSelect={selectSection}
          badges={sectionBadges}
        />
      </div>

      {/*
        Three columns from `xl` up — section rail, selected section, pricing
        panel — and one column below. Each side column collapses to a
        narrow strip. `minmax(0,1fr)` lets the middle track shrink below
        its content's intrinsic width, so a long line-item name can never
        push the grid wider than the viewport. The template is inline
        because it depends on both collapse flags; below xl the element is
        not a grid, so it has no effect there.
      */}
      <div
        className={`${PAGE_CONTAINER} pb-4 pt-4 md:pb-6 md:pt-6 xl:grid xl:items-start xl:gap-6 xl:pb-8 xl:pt-6`}
        style={{
          gridTemplateColumns: `${navCollapsed ? '60px' : '232px'} minmax(0,1fr) ${pricingCollapsed ? '52px' : '320px'}`,
        }}
      >
        <OrderSectionRail
          active={section}
          isSaved={Boolean(id)}
          onSelect={selectSection}
          badges={sectionBadges}
          topActions={topNavActions}
          bottomActions={bottomNavActions}
          summary={railSummary}
          collapsed={navCollapsed}
          onToggleCollapsed={toggleNavCollapsed}
        />

        {/* ── Selected section ── */}
        <div className="flex w-full min-w-0 flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="mr-auto text-lg font-bold text-text-primary">{sectionLabel}</h2>
            {sectionToolbar && <div className="flex flex-wrap gap-2 max-sm:w-full">{sectionToolbar}</div>}
          </div>
          {sectionBody}
        </div>

        {/*
          ── Pricing panel (xl+) ──
          Live pricing per item, totals, discount and Save. `max-h` +
          `overflow-y-auto` on the body keep a 40-item order's list
          scrollable while the totals and Save stay pinned. Collapsed, it
          shrinks to a strip that still shows the running figure and Save.
        */}
        {pricingCollapsed ? (
          <aside className={`${sideStickyCls} hidden flex-col items-center gap-3 rounded-xl border border-border-light bg-surface py-2 shadow-md xl:flex`}>
            <button
              type="button"
              onClick={togglePricingCollapsed}
              aria-expanded={false}
              aria-label="Expand pricing panel"
              title="Expand pricing"
              className="flex h-8 w-8 items-center justify-center rounded-md text-text-muted hover:bg-surface-sunken hover:text-text-primary"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <path d="M15 3v18M10 15l-3-3 3-3" />
              </svg>
            </button>
            <span className="rotate-180 font-mono text-13px font-semibold text-text-primary [writing-mode:vertical-rl]">
              {postConfirm ? 'Balance' : 'Total'} ${(postConfirm ? balance : totals.total).toFixed(2)}
            </span>
            <button
              type="button"
              onClick={handleSaveDraft}
              disabled={!canAct}
              title={saving ? 'Saving…' : 'Save'}
              aria-label="Save"
              className={`${saveButtonCls} mt-auto h-10 w-10`}
            >
              {ICONS.save}
            </button>
          </aside>
        ) : (
          <aside className={`${sideStickyCls} hidden flex-col overflow-hidden rounded-xl border border-border-light bg-surface shadow-md xl:flex`}>
            <div className="flex items-center justify-between gap-2 border-b border-border-light py-2 pl-5 pr-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-text-muted">
                {postConfirm ? 'Order Summary' : 'Live Pricing'}
              </p>
              <button
                type="button"
                onClick={togglePricingCollapsed}
                aria-expanded
                aria-label="Collapse pricing panel"
                title="Collapse pricing"
                className="flex h-8 w-8 items-center justify-center rounded-md text-text-muted hover:bg-surface-sunken hover:text-text-primary"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="3" y="3" width="18" height="18" rx="2" />
                  <path d="M15 3v18M8 9l3 3-3 3" />
                </svg>
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
              {items.length === 0 && (
                <p className="text-13px text-text-muted">Add a line item to see pricing.</p>
              )}
              {items.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => setPricingItemsOpen((v) => !v)}
                    aria-expanded={pricingItemsOpen}
                    aria-controls="pricing-items-list"
                    className="-mx-2 flex w-[calc(100%+1rem)] items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left hover:bg-surface-sunken"
                  >
                    <span className="text-13px font-semibold text-text-primary">
                      Items <span className="font-normal text-text-muted">({items.length})</span>
                    </span>
                    <svg
                      width="16"
                      height="16"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                      className={`text-text-muted transition-transform ${pricingItemsOpen ? 'rotate-180' : ''}`}
                    >
                      <path d="M6 9l6 6 6-6" />
                    </svg>
                  </button>
                  {pricingItemsOpen && (
                    <div id="pricing-items-list" className="mt-2">
                    {items.map((it, i) => (
                      <div key={it.key} className="mb-2.5 flex justify-between gap-3">
                        {/* Wraps rather than truncates — the label is how two
                            similar lines are told apart. `wrap-anywhere` keeps
                            the panel's width from growing with the longest one. */}
                        <span className="min-w-0 wrap-anywhere text-13px text-text-secondary">
                          {draftLabel(it, i)}
                        </span>
                        <span className="shrink-0 font-mono text-13px text-text-primary">
                          {itemPrices[i] ? `$${itemPrices[i].toFixed(2)}` : '—'}
                        </span>
                      </div>
                    ))}
                    </div>
                  )}
                </>
              )}
              <div className="mt-4 flex flex-col gap-2 border-t border-border-light pt-3.5">
                {materialUsageTrigger}
                {discountControl}
                {totalsRows}
                {postConfirm && (
                  <div className="mt-2 flex items-baseline justify-between border-t border-border-light pt-2.5">
                    <span className="text-13px text-text-secondary">Balance due</span>
                    <span
                      className={`font-mono text-sm font-semibold ${balance <= 0 ? 'text-success' : 'text-text-primary'}`}
                    >
                      ${balance.toFixed(2)}
                    </span>
                  </div>
                )}
              </div>
            </div>
            <div className="border-t border-border-light px-5 py-4">
              <button
                type="button"
                onClick={handleSaveDraft}
                disabled={!canAct}
                className={`${saveButtonCls} h-[46px] w-full`}
              >
                {ICONS.save}
                {saving ? 'Saving…' : 'Save'}
              </button>
            </div>
          </aside>
        )}
      </div>

      {/* ── Sticky action bar, below `xl` ──
          The running total (balance once confirmed) and Save, at every
          width where the pricing panel is absent. Lifecycle actions moved
          to the Order Details section, so the bar is one row. It is
          `fixed` so it stays put while the page scrolls, slides away while
          the keyboard is up (see `keyboardOpen`), and reports its height
          as `--action-bar-h` so the page reserves exactly that room.
          `app-shell-main` offsets it past the nav rail on tablets. */}
      <div
        ref={setActionBar}
        className={`app-shell-main fixed inset-x-0 bottom-0 z-10 border-t border-border bg-surface py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] transition-transform duration-200 xl:hidden ${keyboardOpen ? 'pointer-events-none translate-y-full' : ''
          }`}
      >
        <div className={`${PAGE_CONTAINER} flex items-center justify-between gap-3`}>
          <div className="flex min-w-0 flex-col">
            <span className="text-12px text-text-secondary">
              {postConfirm ? 'Balance due' : 'Running total'}
            </span>
            <span className="font-mono text-xl font-semibold text-text-primary">
              ${(postConfirm ? balance : totals.total).toFixed(2)}
            </span>
          </div>
          <button
            type="button"
            onClick={handleSaveDraft}
            disabled={!canAct}
            className={`${saveButtonCls} h-12 shrink-0 px-6`}
          >
            {ICONS.save}
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>

      {/* Customer selector bottom sheet */}
      {sheet === 'customer' && (
        <div className={CUSTOMER_SHEET_OVERLAY} onClick={() => setSheet('none')}>
          <div
            className={CUSTOMER_SHEET_PANEL}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex gap-2">
              <input
                autoFocus
                type="search"
                placeholder="Search customers…"
                value={customerTerm}
                onChange={(e) => setCustomerTerm(e.target.value)}
                className="h-11 min-w-0 flex-1 rounded-md border border-border-input bg-surface px-3 text-sm"
              />
              <button
                onClick={() => setAddingCustomer(true)}
                className="h-11 shrink-0 rounded-md border border-border-input bg-surface px-3 text-13px font-medium text-brand-600 hover:bg-surface-muted"
              >
                + Add customer
              </button>
            </div>
            <ul className="flex flex-col gap-1">
              {(customersQ.data ?? []).map((cust) => (
                <li key={cust.id}>
                  <button
                    onClick={() => {
                      setCustomer(cust);
                      setSheet('none');
                    }}
                    className="w-full rounded-sm p-3 text-left hover:bg-surface-sunken"
                  >
                    <span className="block text-sm font-medium text-text-primary">
                      {displayName(cust)}
                    </span>
                    <span className="block text-13px text-text-muted">
                      {[cust.phone, cust.email].filter(Boolean).join(' · ')}
                    </span>
                  </button>
                </li>
              ))}
              {customersQ.data?.length === 0 && (
                <p className="p-3 text-sm text-text-muted">No customers found.</p>
              )}
            </ul>
          </div>
        </div>
      )}

      {/* Internal fabric breakdown. Rendered ONCE for the whole page —
          its trigger is what appears at each breakpoint. Read-only by
          design: it reports quantities and writes nothing back. */}
      <MaterialUsageDialog
        open={materialUsageOpen}
        onClose={() => setMaterialUsageOpen(false)}
        summary={materialUsage}
        selected={materialUsagePicks}
        onSelectedChange={setMaterialUsagePicks}
      />

      {/* Quick add-customer pop-up; the new customer is auto-selected. */}
      {addingCustomer && (
        <CustomerCreateModal
          onClose={() => setAddingCustomer(false)}
          onCreated={(created) => {
            setCustomer(created);
            setAddingCustomer(false);
            setSheet('none');
          }}
        />
      )}

      {/*
        Inline customer-record editor. Mounted here, at the page tail,
        rather than beside the card — the card sits inside the
        `fieldset disabled={readOnly}` wrapper, and a dialog rendered in
        that subtree would inherit the disabled state and present a form
        nobody can type into. Writes the customer row only; the order is
        neither saved nor dirtied.
      */}
      {editingCustomer && customer && (
        <CustomerEditModal
          customer={customer}
          onClose={() => setEditingCustomer(false)}
          onSaved={(saved) => {
            setCustomer(saved);
            setEditingCustomer(false);
          }}
        />
      )}

      {/* Preset picker bottom sheet */}
      {sheet === 'preset' && (
        <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 lg:items-center" onClick={() => setSheet('none')}>
          <div
            className={`${SHEET_PANEL} lg:max-w-md`}
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="mb-3 text-sm font-semibold text-text-primary">Add preset item</h2>
            <ul className="flex flex-col gap-1">
              {(presetsQ.data ?? [])
                .filter((p) => p.active)
                .map((p) => (
                  <li key={p.id}>
                    <button
                      onClick={() => addPreset(p)}
                      className="flex w-full items-center justify-between rounded-sm p-3 text-left hover:bg-surface-sunken"
                    >
                      <span>
                        <span className="block text-sm font-medium text-text-primary">{p.name}</span>
                        {p.description && (
                          <span className="block text-13px text-text-muted">{p.description}</span>
                        )}
                      </span>
                      <span className="font-mono text-13px font-medium text-text-secondary">
                        ${Number(p.unit_price).toFixed(2)}
                      </span>
                    </button>
                  </li>
                ))}
            </ul>
          </div>
        </div>
      )}

      {/* Record payment bottom sheet */}
      {sheet === 'payment' && (
        <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 lg:items-center" onClick={() => setSheet('none')}>
          <div
            className={`${SHEET_PANEL} lg:max-w-md`}
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="mb-1 text-sm font-semibold text-text-primary">Record payment</h2>
            <p className="mb-3 text-13px text-text-muted">
              Balance due <span className="font-mono">${balance.toFixed(2)}</span>
            </p>

            {/* Unmatched e-Transfers — tap one to autofill the form below */}
            {(pendingEtransfersQ.data?.length ?? 0) > 0 && (
              <div className="mb-3 rounded-md border border-border-light bg-surface-sunken p-2.5">
                <p className="mb-2 px-1 text-11px font-semibold uppercase tracking-wider text-text-muted">
                  Received e-Transfers ({pendingEtransfersQ.data!.length})
                </p>
                <ul className="flex flex-col gap-1.5">
                  {pendingEtransfersQ.data!.map((t) => {
                    const selected = payEtransferId === t.id;
                    return (
                      <li
                        key={t.id}
                        className={`flex items-center gap-2 rounded-sm border bg-surface px-2.5 py-2 ${selected ? 'border-brand-600' : 'border-border-input'
                          }`}
                      >
                        <button
                          type="button"
                          onClick={() => applyEtransfer(t)}
                          className="min-w-0 flex-1 text-left"
                        >
                          <span className="flex items-baseline justify-between gap-2">
                            <span className="font-mono text-13px font-semibold text-text-primary">
                              ${t.amount.toFixed(2)}
                            </span>
                            <span className="truncate text-12px text-text-secondary">
                              {t.sender || 'Unknown sender'}
                            </span>
                          </span>
                          <span className="mt-0.5 block truncate text-11px text-text-muted">
                            {new Date(t.received_at).toLocaleDateString()}
                            {t.reference_message ? ` · ${t.reference_message}` : ''}
                          </span>
                        </button>
                        {selected && (
                          <span className="shrink-0 rounded-sm bg-brand-100 px-1.5 py-0.5 text-10px font-semibold text-brand-700">
                            Selected
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => dismissEtransferMut.mutate(t.id)}
                          disabled={dismissEtransferMut.isPending}
                          aria-label={`Dismiss e-Transfer of $${t.amount.toFixed(2)}`}
                          title="Dismiss"
                          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-text-muted hover:bg-surface-sunken hover:text-danger disabled:opacity-40"
                        >
                          ✕
                        </button>
                      </li>
                    );
                  })}
                </ul>
                <p className="mt-2 px-1 text-11px text-text-muted">
                  Tap one to fill this form, then Record payment.
                </p>
              </div>
            )}

            <div className="flex flex-col gap-3">
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-text-secondary">Amount</span>
                <input
                  autoFocus
                  inputMode="decimal"
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                  placeholder="0.00"
                  className="h-11 w-full rounded-md border border-border-input bg-surface px-3 text-right font-mono text-sm"
                />
              </label>
              <DatePicker label="Payment date" value={payDate} onChange={(d) => d && setPayDate(d)} />
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-text-secondary">
                  Note (optional)
                </span>
                <input
                  value={payNote}
                  onChange={(e) => setPayNote(e.target.value)}
                  placeholder="e.g. e-Transfer deposit"
                  className="h-11 w-full rounded-md border border-border-input bg-surface px-3 text-sm"
                />
              </label>
              <div className="mt-1 flex gap-2">
                <button
                  onClick={() => setSheet('none')}
                  className="h-11 flex-1 rounded-md border border-border-input bg-surface text-13px font-medium text-text-secondary"
                >
                  Cancel
                </button>
                <button
                  onClick={() => void submitPayment()}
                  disabled={paymentMut.isPending}
                  className="h-11 flex-[2] rounded-sm bg-brand-600 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-40"
                >
                  {paymentMut.isPending ? 'Saving…' : 'Record Payment'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Deny cancellation request (with optional explanation emailed) */}
      {sheet === 'cancelDeny' && (
        <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 lg:items-center" onClick={() => setSheet('none')}>
          <div
            className={`${SHEET_PANEL} lg:max-w-md`}
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="mb-1 text-sm font-semibold text-text-primary">
              Deny cancellation request
            </h2>
            <p className="mb-3 text-13px text-text-muted">
              {customer?.email
                ? `The order stays confirmed and we'll email ${customer.email} to let them know.`
                : 'The order stays confirmed. This customer has no email address on file, so they will not be notified.'}
            </p>
            <div className="flex flex-col gap-3">
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-text-secondary">
                  Explanation to include (optional)
                </span>
                <textarea
                  autoFocus
                  value={cancelDenyMessage}
                  onChange={(e) => setCancelDenyMessage(e.target.value)}
                  maxLength={1000}
                  rows={4}
                  placeholder="e.g. Your blinds are already in production, so we're unable to cancel at this stage."
                  className="w-full rounded-md border border-border-input bg-surface px-3 py-2 text-sm"
                />
              </label>
              <div className="mt-1 flex gap-2">
                <button
                  onClick={() => setSheet('none')}
                  className="h-11 flex-1 rounded-md border border-border-input bg-surface text-13px font-medium text-text-secondary"
                >
                  Cancel
                </button>
                <button
                  onClick={submitCancelDeny}
                  disabled={resolveCancelMut.isPending}
                  className="h-11 flex-[2] rounded-sm bg-brand-600 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-40"
                >
                  {resolveCancelMut.isPending ? 'Sending…' : 'Deny request'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Send invoice bottom sheet (with optional message). Estimates go through SendEstimatesDialog instead. */}
      {sheet === 'send' && (
        <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 lg:items-center" onClick={() => setSheet('none')}>
          <div
            className={`${SHEET_PANEL} lg:max-w-md`}
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="mb-1 text-sm font-semibold text-text-primary">
              Send invoice
            </h2>
            <p className="mb-3 text-13px text-text-muted">
              We&apos;ll email {customer?.email ?? 'the customer'} the invoice PDF and a link to view the order online.
            </p>
            <div className="flex flex-col gap-3">
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-text-secondary">
                  Message to include (optional)
                </span>
                <textarea
                  autoFocus
                  value={sendMessage}
                  onChange={(e) => setSendMessage(e.target.value)}
                  maxLength={1000}
                  rows={4}
                  placeholder="e.g. Thanks for your time today — let me know if you have any questions."
                  className="w-full rounded-md border border-border-input bg-surface px-3 py-2 text-sm"
                />
              </label>
              {/*
                Copy-only path: the same customer page the email links
                to, for consultants who send over WhatsApp/SMS instead.
                Hidden on an unsaved draft, which has no token yet.
              */}
              {id && (
                <CopyLinkField
                  label="Invoice link for the customer"
                  value={sendLink}
                  error={sendLinkError}
                  hint="Opens the same page the email links to — anyone with this link can view it."
                />
              )}
              <div className="mt-1 flex gap-2">
                <button
                  onClick={() => setSheet('none')}
                  className="h-11 flex-1 rounded-md border border-border-input bg-surface text-13px font-medium text-text-secondary"
                >
                  Cancel
                </button>
                <button
                  onClick={submitSend}
                  disabled={sendInvoiceMut.isPending}
                  className="h-11 flex-[2] rounded-sm bg-brand-600 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-40"
                >
                  {sendInvoiceMut.isPending ? 'Sending…' : 'Send Invoice'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/*
        Multi-estimate send picker, opened by Send on an estimate after the page
        has saved. Customer-scoped: it lists this customer's sendable estimates,
        and its own hooks refresh this order's detail and log caches after a send.
      */}
      {estimatePickerOpen && customer && (
        <SendEstimatesDialog
          customerId={customer.id}
          customerEmail={customer.email}
          onClose={() => setEstimatePickerOpen(false)}
        />
      )}

      {/* Send receipt bottom sheet (per payment, with optional message) */}
      {sheet === 'receipt' && receiptPayment && (
        <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 lg:items-center" onClick={() => setSheet('none')}>
          <div
            className={`${SHEET_PANEL} lg:max-w-md`}
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="mb-1 text-sm font-semibold text-text-primary">
              {receiptPayment.receipt_sent_at ? 'Resend receipt' : 'Send receipt'}
            </h2>
            <p className="mb-3 text-13px text-text-muted">
              We&apos;ll email {customer?.email ?? 'the customer'} a receipt for the{' '}
              <span className="font-mono">${Number(receiptPayment.amount).toFixed(2)}</span> payment
              received on {receiptPayment.paid_on}, with the order&apos;s balance summary.
            </p>
            <div className="flex flex-col gap-3">
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-text-secondary">
                  Message to include (optional)
                </span>
                <textarea
                  autoFocus
                  value={receiptMessage}
                  onChange={(e) => setReceiptMessage(e.target.value)}
                  maxLength={1000}
                  rows={4}
                  placeholder="e.g. Thank you for your payment — we'll be in touch about next steps."
                  className="w-full rounded-md border border-border-input bg-surface px-3 py-2 text-sm"
                />
              </label>
              <div className="mt-1 flex gap-2">
                <button
                  onClick={() => setSheet('none')}
                  className="h-11 flex-1 rounded-md border border-border-input bg-surface text-13px font-medium text-text-secondary"
                >
                  Cancel
                </button>
                <button
                  onClick={submitReceipt}
                  disabled={receiptMut.isPending || !customer?.email}
                  className="h-11 flex-[2] rounded-sm bg-brand-600 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-40"
                >
                  {receiptMut.isPending ? 'Sending…' : 'Send Receipt'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Send warranty bottom sheet (whole order, with optional message) */}
      {sheet === 'warranty' && (
        <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 lg:items-center" onClick={() => setSheet('none')}>
          <div
            className="w-full rounded-t-sm bg-surface p-4 lg:max-w-md lg:rounded-sm"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="mb-1 text-sm font-semibold text-text-primary">
              {existing?.warranty_sent_at ? 'Resend warranty' : 'Send warranty'}
            </h2>
            <p className="mb-3 text-13px text-text-muted">
              We&apos;ll email {customer?.email ?? 'the customer'} the warranty certificate for
              this order as a PDF. Coverage runs from the date the order was paid in full and
              the dates never change on a resend.
            </p>
            <div className="flex flex-col gap-3">
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-text-secondary">
                  Message to include (optional)
                </span>
                <textarea
                  autoFocus
                  value={warrantyMessage}
                  onChange={(e) => setWarrantyMessage(e.target.value)}
                  maxLength={1000}
                  rows={4}
                  placeholder="e.g. Here's your warranty certificate — keep it somewhere safe."
                  className="w-full rounded-md border border-border-input bg-surface px-3 py-2 text-sm"
                />
              </label>
              <div className="mt-1 flex gap-2">
                <button
                  onClick={() => setSheet('none')}
                  className="h-11 flex-1 rounded-md border border-border-input bg-surface text-13px font-medium text-text-secondary"
                >
                  Cancel
                </button>
                <button
                  onClick={submitWarranty}
                  disabled={warrantyMut.isPending || !customer?.email}
                  className="h-11 flex-[2] rounded-sm bg-brand-600 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-40"
                >
                  {warrantyMut.isPending ? 'Sending…' : 'Send Warranty'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Edit item popup (individual) */}
      {sheet === 'editItem' && editDraft && (() => {
        const isBlind = editDraft.item_type === 'blind';
        const title = isBlind
          ? `Edit Blind — ${(editDraft as BlindDraft).room_name || 'Item'}`
          : `Edit ${editDraft.item_type === 'preset' ? 'Preset' : 'Custom'} Item`;
        // Blind forms render these inside their own "Details" section (via
        // the `footer` prop); flat forms keep them under the whole form.
        const actions = (
          <div className="mt-4 flex gap-2">
            <button
              onClick={cancelEdit}
              className="h-11 flex-1 rounded-md border border-border-input bg-surface text-13px font-medium text-text-secondary"
            >
              Cancel
            </button>
            <button
              onClick={saveEdit}
              className="h-11 flex-[2] rounded-sm bg-brand-600 text-sm font-semibold text-white hover:bg-brand-700"
            >
              Save changes
            </button>
          </div>
        );
        return (
          <div
            className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 lg:items-center"
            onClick={cancelEdit}
          >
            <div
              className={`${SHEET_PANEL} lg:max-w-3xl`}
              onClick={(e) => e.stopPropagation()}
            >
              <h2 className="mb-4 text-sm font-semibold text-text-primary">{title}</h2>
              {isBlind ? (
                <BlindEditForm
                  draft={editDraft as BlindDraft}
                  catalogs={catalogs}
                  onChange={(next) => setEditDraft(next)}
                  footer={actions}
                />
              ) : (
                <>
                  <FlatEditForm
                    draft={editDraft as FlatDraft}
                    onChange={(next) => setEditDraft(next)}
                  />
                  {actions}
                </>
              )}
            </div>
          </div>
        );
      })()}

      {/* Bulk edit popup — material and the hardware slots of ONE type */}
      {sheet === 'bulkEdit' && (() => {
        // The selection is live state; if it stopped being an all-blind
        // selection while the sheet was open there is nothing to edit, so
        // the sheet closes itself. A selection that merely lost its shared
        // TYPE stays open — the form re-renders scope-less and asks for a
        // type, which is a valid state here.
        const selection = bulkEditSelection(items, selected);
        if (!selection.ok) return null;
        const count = selection.keys.length;
        const plural = count !== 1 ? 's' : '';
        return (
          <div
            className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 lg:items-center"
            onClick={() => setSheet('none')}
          >
            <div
              className={`${SHEET_PANEL} lg:max-w-lg`}
              onClick={(e) => e.stopPropagation()}
            >
              <h2 className="mb-1 text-sm font-semibold text-text-primary">Bulk edit options</h2>
              <p className="mb-4 text-13px text-text-muted">
                {selection.blindsType
                  ? `Editing ${count} ${selection.blindsType} item${plural}.`
                  : selection.mixed
                    ? `Editing ${count} item${plural} of different blind types.`
                    : `Editing ${count} item${plural} with no blind type yet.`}
              </p>
              <BulkEditForm
                state={bulkState}
                catalogs={catalogs}
                blindsType={selection.blindsType}
                mixed={selection.mixed}
                onChange={setBulkState}
              />
              <div className="mt-4 flex gap-2">
                <button
                  onClick={() => setSheet('none')}
                  className="h-11 flex-1 rounded-md border border-border-input bg-surface text-13px font-medium text-text-secondary"
                >
                  Cancel
                </button>
                <button
                  onClick={applyBulkEdit}
                  disabled={Object.values(bulkState).every((v) => !v)}
                  className="h-11 flex-[2] rounded-sm bg-brand-600 text-sm font-semibold text-white hover:bg-brand-700 disabled:opacity-40"
                >
                  Apply to selected
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Bulk-add sheet — one shared config per blind type ("section"),
          many measurement rows underneath it. See `BulkAddSheet.tsx`.
          Mounted only while active (like every other sheet on this
          screen) rather than kept alive and toggled via `open`, so its
          internally-owned `sections` state cannot survive into a later
          reopened pass. */}
      {sheet === 'bulkAdd' && (
        <BulkAddSheet
          open
          catalogs={catalogs}
          onCancel={() => setSheet('none')}
          onAdd={(drafts) => {
            setItems((list) => [...list, ...drafts]);
            setSheet('none');
          }}
        />
      )}

      {(() => {
        const idx = pendingDelete.length === 1 ? items.findIndex((it) => it.key === pendingDelete[0]) : -1;
        return (
          <DeleteItemsDialog
            count={pendingDelete.length}
            itemName={idx >= 0 ? lineItemName(items[idx], idx) : undefined}
            onConfirm={confirmPendingDelete}
            onCancel={() => setPendingDelete([])}
          />
        );
      })()}

      <RestoreDraftDialog draft={draftOffer} onRestore={restoreDraft} onDiscard={discardDraft} />
    </div>

  );
}
