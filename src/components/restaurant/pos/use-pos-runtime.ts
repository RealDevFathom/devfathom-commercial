'use client';

import { browserUuid } from '@/lib/browser-uuid';

import {
  type FormEvent,
  type ComponentProps,
  type ChangeEventHandler,
  type MouseEventHandler,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';

import type { CheckoutPanel } from './checkout-panel';
import {
  useTerminalSession,
  request,
  authHeaders,
  RequestError,
  messageFrom,
  isDefinitiveMutationFailure,
  type Runtime,
  type TerminalSessionLifecycle,
} from './use-terminal-session';
export type { PosNotice } from './use-terminal-session';
import type { DrawerPanel } from './drawer-panel';
import type { DayClosePanel } from './day-close-panel';
import type { MenuGrid, AddMenuItemInput, EffectiveMenu } from './menu-grid';
import type { OperatorSwitch } from './operator-switch';
import type { Input } from '@/components/ui/input';
import type { StatusPill } from '@/components/ui/status-pill';
import type { RefundPanel } from './refund-panel';
import {
  canCloseDeliveredOrder,
  type OrderTicketPanel,
  type OrderDetail,
  type VoidItemInput,
} from './order-ticket-panel';
import { type OrderChannel } from '@/lib/restaurant/order-channels';
import { quoteDraftSubtotal } from '@/lib/restaurant/draft-check-total';
import { compare } from '@/lib/restaurant/money-arithmetic';
import {
  createIndexedDbDriver,
  createMemoryDriver,
  isPosStoreSupported,
  type PosCatalogSnapshot,
} from '@/lib/restaurant/pos-client-store';
import {
  composerProofNeedsRenewal,
  countQueuedCommands,
  type PosDraftReview,
  type PosQueueSnapshot,
  type PosQuotedModifier,
} from '@/lib/restaurant/pos-command-queue';
import { PosOfflineRuntime } from '@/lib/restaurant/pos-offline-runtime';
import {
  type BranchCommercialTerms,
  type CommercialTermsQuote,
  reviveCommercialTerms,
} from '@/lib/restaurant/commercial-terms';

type Channel = OrderChannel;
type OpenOrder = {
  id: string;
  orderNumber: number;
  status: string;
  channel: Channel;
  activeTableIds: string[];
  itemCount: number;
  subtotal: string;
};
type LocalDraftLine = AddMenuItemInput & {
  lineId: string;
  name: string;
  quotedUnitPrice: string;
  /** The modifier deltas shown when the line was added; reviewed again before replay. */
  quotedModifiers: PosQuotedModifier[];
};
type DeliveryCustomer = {
  customerId: string;
  displayName: string | null;
  identifiers: { masked: string }[];
};
type DeliveryAddress = { id: string; label: string; recipientName: string; isDefault: boolean };
type DeliveryZone = {
  id: string;
  name: string;
  areaPostalLabel: string | null;
  fee: string;
  minimumSubtotal: string;
  promisedMinutes: number;
};
type TerminalLayout = {
  publishedChannels?: Channel[];
  floors: Array<{
    id: string;
    name: string;
    tables: Array<{
      id: string;
      code: string;
      capacity: number;
      occupied: boolean;
      activeOrderIds: string[];
    }>;
  }>;
  sections: Array<{ id: string; name: string }>;
};

// Renewing the composer proof replaces the runtime object without changing the session.
function sameTerminalSession(current: Runtime | null, expected: Runtime) {
  return (
    current?.sessionId === expected.sessionId &&
    current.state === expected.state &&
    current.organizationId === expected.organizationId &&
    current.branchId === expected.branchId &&
    current.deviceId === expected.deviceId &&
    current.operator?.staffProfileId === expected.operator?.staffProfileId
  );
}

function effectiveMenuPath(channel: Channel, publicationId?: string | null) {
  const query = new URLSearchParams({ channel });
  if (publicationId) query.set('publicationId', publicationId);
  return `/api/restaurant/orders/effective-menu?${query}`;
}

function cachedMenu(catalog: PosCatalogSnapshot): EffectiveMenu {
  return {
    version: catalog.version,
    publicationId: catalog.publicationId,
    channelOpen: catalog.channelOpen,
    menu: { id: catalog.menuId, name: catalog.menuName },
    sections: catalog.sections.map((section) => ({
      id: section.sectionId,
      name: section.name,
      items: section.items.map((item) => ({
        id: item.menuItemId,
        displayName: item.name,
        product: { name: item.name },
        price: item.price,
        available: item.available,
      })),
    })),
  };
}

export function usePosRuntime({ demo = false }: { demo?: boolean }) {
  const lifecycleRef = useRef<TerminalSessionLifecycle>({});
  const {
    runtime,
    setRuntime,
    runtimeBoundary: runtimeRef,
    enrollmentState,
    setEnrollmentState,
    operators,
    operatorId,
    setOperatorId,
    operatorDirectoryState,
    operatorPin,
    setOperatorPin,
    pending,
    setPending,
    notice,
    setNotice,
    online,
    idempotencyKeys,
    loadOperators,
    checkoutRequest,
    handleError,
    clearTerminalState,
    unlock,
    lock,
    switchOperator,
  } = useTerminalSession({ demo, lifecycleRef });
  const [channel, setChannel] = useState<Channel>('DINE_IN');
  const [tableIds, setTableIds] = useState<string[]>([]);
  const [covers, setCovers] = useState('');
  const [sectionId, setSectionId] = useState('');
  const [customerQuery, setCustomerQuery] = useState('');
  const [deliveryCustomers, setDeliveryCustomers] = useState<DeliveryCustomer[]>([]);
  const [deliveryCustomer, setDeliveryCustomer] = useState<DeliveryCustomer | null>(null);
  const [deliveryAddresses, setDeliveryAddresses] = useState<DeliveryAddress[]>([]);
  const [deliveryAddressId, setDeliveryAddressId] = useState('');
  const [deliveryZones, setDeliveryZones] = useState<DeliveryZone[]>([]);
  const [deliveryZoneId, setDeliveryZoneId] = useState('');
  const [deliveryInstructions, setDeliveryInstructions] = useState('');
  const [layout, setLayout] = useState<TerminalLayout | null>(null);
  const [layoutState, setLayoutState] = useState<'idle' | 'loading' | 'ready' | 'error' | 'denied'>(
    'idle'
  );
  const [draftMenu, setDraftMenu] = useState<EffectiveMenu | null>(null);
  const [commercialTerms, setCommercialTerms] = useState<CommercialTermsQuote | null>(null);
  const [orderMenu, setOrderMenu] = useState<EffectiveMenu | null>(null);
  const [openOrders, setOpenOrders] = useState<OpenOrder[]>([]);
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [draftLines, setDraftLines] = useState<LocalDraftLine[]>([]);
  const [draftRevision, setDraftRevision] = useState(0);
  const [checkoutOrderId, setCheckoutOrderId] = useState<string | null>(null);
  const stateEpoch = useRef(0);
  const latestOpenOrdersRequest = useRef(0);
  const latestLayoutRequest = useRef(0);
  const closeInFlight = useRef(false);
  const deliveryCustomerBoundary = useRef<DeliveryCustomer | null>(null);
  const offlineRuntime = useRef<PosOfflineRuntime | null>(null);
  const [queue, setQueue] = useState<PosQueueSnapshot | null>(null);
  const [discardedCount, setDiscardedCount] = useState(0);
  const [revoked, setRevoked] = useState(false);
  const queuedCount = queue ? countQueuedCommands(queue) : 0;
  const reviewDrafts =
    queue?.drafts.filter(
      (draft) => draft.status === 'NEEDS_REVIEW' || draft.status === 'QUARANTINED'
    ) ?? [];

  const loadCommercialTerms = useCallback(async (activeRuntime: Runtime) => {
    const epoch = stateEpoch.current;
    try {
      const data = await request<BranchCommercialTerms>('/api/restaurant/orders/commercial-terms', {
        headers: authHeaders(activeRuntime),
      });
      if (epoch !== stateEpoch.current) return;
      setCommercialTerms(reviveCommercialTerms(data));
    } catch {
      if (epoch !== stateEpoch.current) return;
      setCommercialTerms(null);
    }
  }, []);

  const loadLayout = useCallback(
    async (activeRuntime: Runtime) => {
      const requestId = ++latestLayoutRequest.current;
      const isCurrent = () =>
        requestId === latestLayoutRequest.current &&
        sameTerminalSession(runtimeRef.current, activeRuntime);
      setLayoutState('loading');
      try {
        const data = await request<TerminalLayout>('/api/restaurant/terminal/layout', {
          headers: authHeaders(activeRuntime),
        });
        if (!isCurrent()) return;
        setLayout(data);
        setLayoutState('ready');
        return data;
      } catch (error) {
        if (!isCurrent()) return;
        setLayout(null);
        setLayoutState(error instanceof RequestError && error.status === 403 ? 'denied' : 'error');
      }
    },
    [runtimeRef]
  );

  const clearDeliveryState = useCallback((advanceEpoch = true) => {
    if (advanceEpoch) stateEpoch.current += 1;
    setCustomerQuery('');
    setDeliveryCustomers([]);
    setDeliveryCustomer(null);
    deliveryCustomerBoundary.current = null;
    setDeliveryAddresses([]);
    setDeliveryAddressId('');
    setDeliveryZones([]);
    setDeliveryZoneId('');
    setDeliveryInstructions('');
  }, []);

  const clearWorkspace = useCallback(() => {
    stateEpoch.current += 1;
    setDraftMenu(null);
    setOrderMenu(null);
    setOrder(null);
    setDraftLines([]);
    setCheckoutOrderId(null);
    setOpenOrders([]);
    setLayout(null);
    setLayoutState('idle');
    setCommercialTerms(null);
    clearDeliveryState(false);
  }, [clearDeliveryState]);

  const captureDeliveryBoundary = useCallback(
    (activeRuntime: Runtime, customerId: string | null) => ({
      epoch: stateEpoch.current,
      organizationId: activeRuntime.organizationId,
      branchId: activeRuntime.branchId,
      deviceId: activeRuntime.deviceId,
      sessionId: activeRuntime.sessionId,
      operatorId: activeRuntime.operator?.staffProfileId ?? null,
      customerId,
    }),
    []
  );

  const deliveryBoundaryIsCurrent = useCallback(
    (boundary: ReturnType<typeof captureDeliveryBoundary>) => {
      const current = runtimeRef.current;
      return (
        boundary.epoch === stateEpoch.current &&
        current?.organizationId === boundary.organizationId &&
        current.branchId === boundary.branchId &&
        current.deviceId === boundary.deviceId &&
        current.sessionId === boundary.sessionId &&
        (current.operator?.staffProfileId ?? null) === boundary.operatorId &&
        (deliveryCustomerBoundary.current?.customerId ?? null) === boundary.customerId
      );
    },
    [runtimeRef]
  );

  const syncQueue = useCallback(() => {
    setQueue(offlineRuntime.current?.snapshot().queue ?? null);
  }, []);

  const loadOpenOrders = useCallback(
    async (activeRuntime = runtime, standalone = true) => {
      if (!activeRuntime || !sameTerminalSession(runtimeRef.current, activeRuntime)) return;
      // Guest edits invalidate delivery lookups, not branch-wide replay results.
      const requestId = ++latestOpenOrdersRequest.current;
      if (standalone) setPending('orders');
      try {
        const data = await request<{ orders: OpenOrder[] }>('/api/restaurant/orders/open-orders', {
          headers: authHeaders(activeRuntime),
        });
        if (
          !sameTerminalSession(runtimeRef.current, activeRuntime) ||
          requestId !== latestOpenOrdersRequest.current
        )
          return;
        setOpenOrders(data.orders);
        return data.orders;
      } catch (error) {
        if (
          !sameTerminalSession(runtimeRef.current, activeRuntime) ||
          requestId !== latestOpenOrdersRequest.current
        )
          return;
        handleError(error);
      } finally {
        if (standalone) setPending(null);
      }
    },
    [handleError, runtime, runtimeRef, setPending]
  );

  // Read by replay notices only; a directory refresh must not re-trigger replay.
  const operatorsRef = useRef(operators);
  useEffect(() => {
    operatorsRef.current = operators;
  }, [operators]);

  const replayQueue = useCallback(
    async (activeRuntime: Runtime) => {
      const local = offlineRuntime.current;
      if (!local || !navigator.onLine || activeRuntime.state !== 'UNLOCKED') return;
      const staffProfileId = activeRuntime.operator?.staffProfileId;
      if (!staffProfileId || !activeRuntime.composerProof) return;
      const waiting = new Set(
        local
          .snapshot()
          .queue?.drafts.filter(
            (draft) =>
              draft.status !== 'COMPLETED' && draft.composerStaffProfileId === staffProfileId
          )
          .map((draft) => draft.draftId)
      );
      await local.renewComposerProof(
        staffProfileId,
        async (originalProof) => {
          const response = await fetch('/api/restaurant/terminal/renew-composer-proof', {
            method: 'POST',
            cache: 'no-store',
            credentials: 'include',
            headers: { ...authHeaders(activeRuntime, true), 'Content-Type': 'application/json' },
            body: JSON.stringify({ originalProof }),
          });
          if (!response.ok) return null;
          const body = (await response.json().catch(() => null)) as {
            composerProof?: unknown;
          } | null;
          return typeof body?.composerProof === 'string' ? body.composerProof : null;
        },
        (proof) => composerProofNeedsRenewal(proof, activeRuntime.sessionId, Date.now())
      );
      const result = await local.replay(staffProfileId, async (queued) => {
        try {
          const response = await fetch(queued.path, {
            method: queued.method,
            cache: 'no-store',
            credentials: 'include',
            headers: { ...authHeaders(activeRuntime, true), ...queued.headers },
            body: JSON.stringify(queued.body),
            signal: AbortSignal.timeout(10_000),
          });
          const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
          return {
            status: response.status,
            serverMessage: body ? messageFrom(body) : undefined,
            retryAfter: response.headers.get('retry-after'),
            serverRef:
              typeof body?.orderId === 'string'
                ? body.orderId
                : typeof body?.itemId === 'string'
                  ? body.itemId
                  : null,
          };
        } catch {
          return { status: 0 };
        }
      });
      if (
        !sameTerminalSession(runtimeRef.current, activeRuntime) ||
        local !== offlineRuntime.current
      )
        return;
      const completed = local
        .snapshot()
        .queue?.drafts.filter(
          (draft) => waiting.has(draft.draftId) && draft.status === 'COMPLETED'
        );
      if (completed?.length) {
        // Reconcile the final ACK, including an add retried after a lost open response.
        // Never select the replayed order over the cashier's current check.
        const [orders] = await Promise.all([
          loadOpenOrders(activeRuntime, false),
          loadLayout(activeRuntime),
        ]);
        if (!sameTerminalSession(runtimeRef.current, activeRuntime)) return;
        if (orders && result.state === 'IDLE') {
          const numbers = orders
            .filter((order) => completed.some((draft) => draft.serverOrderId === order.id))
            .map((order) => `#${order.orderNumber}`);
          setNotice({
            tone: 'success',
            message: numbers.length
              ? `Synced ${numbers.join(', ')}. Check Open orders to resume.`
              : 'Saved orders synced. Open orders refreshed.',
          });
        }
      }
      syncQueue();
      if (result.state === 'PAUSED' && local.snapshot().queue?.replay === 'PAUSED_REAUTH') {
        const locked = { ...activeRuntime, state: 'LOCKED' as const, operator: null };
        setRuntime(locked);
        clearDeliveryState();
        setOperatorPin('');
        setNotice({
          tone: 'warning',
          message: 'Queued orders are paused. Reauthenticate to resume replay.',
        });
      }
      if (result.state === 'REFUSED' && result.waitingComposers?.length) {
        const names = result.waitingComposers.map(
          (composer) =>
            operatorsRef.current.find((operator) => operator.staffProfileId === composer)
              ?.displayName ?? (composer ? 'another operator' : 'an unverified composer')
        );
        setNotice({
          tone: 'warning',
          message: `Queued orders from ${[...new Set(names)].join(', ')} wait for that operator to sign in on this terminal before they send.`,
        });
      }
      if (result.discarded) {
        setDiscardedCount(result.discarded.drafts);
        setRevoked(true);
        clearTerminalState();
        setNotice({
          tone: 'danger',
          message: `Device revoked. ${result.discarded.drafts} queued order(s) were discarded.`,
        });
      }
    },
    [
      clearDeliveryState,
      clearTerminalState,
      loadLayout,
      loadOpenOrders,
      runtimeRef,
      syncQueue,
      setRuntime,
      setOperatorPin,
      setNotice,
    ]
  );

  function keyFor(intent: string) {
    const existing = idempotencyKeys.current.get(intent);
    if (existing) return existing;
    const key = browserUuid();
    idempotencyKeys.current.set(intent, key);
    return key;
  }

  const loadMenu = useCallback(
    async (nextChannel: Channel, activeRuntime = runtime, standalone = true) => {
      if (!activeRuntime) return;
      const epoch = stateEpoch.current;
      if (standalone) setPending('menu');
      try {
        let data: EffectiveMenu | undefined;
        const catalog = await offlineRuntime.current?.fetchLiveCatalog(nextChannel, async () => {
          data = await request<EffectiveMenu>(effectiveMenuPath(nextChannel), {
            headers: authHeaders(activeRuntime),
          });
          if (epoch !== stateEpoch.current) throw new Error('The terminal session changed.');
          return data;
        });
        if (epoch !== stateEpoch.current) return;
        syncQueue();
        if (!catalog || !data) {
          const latest = offlineRuntime.current?.snapshot().catalog;
          setDraftMenu(latest?.channel === nextChannel ? cachedMenu(latest) : null);
          setNotice({
            tone: 'warning',
            message: 'The menu changed while loading. Refresh it before composing another order.',
          });
          return;
        }
        setDraftMenu(data);
        setNotice({ tone: 'success', message: `${data.menu.name} loaded.` });
      } catch (error) {
        if (epoch !== stateEpoch.current) return;
        const catalog = offlineRuntime.current?.snapshot().catalog;
        if (catalog?.channel === nextChannel) {
          setDraftMenu(cachedMenu(catalog));
          setNotice({ tone: 'warning', message: 'Using the cached catalog while offline.' });
        } else {
          setDraftMenu(null);
          handleError(error);
        }
      } finally {
        if (standalone) setPending(null);
      }
    },
    [handleError, runtime, syncQueue, setPending, setNotice]
  );

  async function loadDetail(orderId: string, activeRuntime = runtime, standalone = true) {
    if (!activeRuntime) return;
    const epoch = stateEpoch.current;
    if (standalone) setPending('detail');
    try {
      const data = await request<OrderDetail>(
        `/api/restaurant/orders/detail?orderId=${encodeURIComponent(orderId)}`,
        { headers: authHeaders(activeRuntime) }
      );
      if (epoch !== stateEpoch.current) return;
      setOrder(data);
      setOrderMenu(null);
      const activeMenu = await request<EffectiveMenu>(
        effectiveMenuPath(data.channel as Channel, data.publicationId),
        { headers: authHeaders(activeRuntime) }
      );
      if (epoch !== stateEpoch.current) return;
      setOrderMenu(activeMenu);
      if (standalone) setNotice({ tone: 'success', message: `Order ${data.orderNumber} active.` });
    } catch (error) {
      if (epoch !== stateEpoch.current) return;
      handleError(error);
    } finally {
      if (standalone) setPending(null);
    }
  }

  const loadUnlockedWorkspace = useCallback(
    async (activeRuntime: Runtime) => {
      await Promise.all([
        loadLayout(activeRuntime).then(async (layout) => {
          if (!sameTerminalSession(runtimeRef.current, activeRuntime)) return;
          // Keep a parked draft on its own channel. A fresh terminal can start
          // directly on e.g. a delivery-only publication without a failed read.
          const published = layout?.publishedChannels;
          if (published?.length === 0) {
            setDraftMenu(null);
            setNotice({ tone: 'warning', message: 'No menu has been published for this branch.' });
            return;
          }
          const initial =
            !draftLines.length && published?.length && !published.includes(channel)
              ? published[0]
              : channel;
          if (initial !== channel) setChannel(initial);
          await loadMenu(initial, activeRuntime, false);
        }),
        loadOpenOrders(activeRuntime, false),
        loadCommercialTerms(activeRuntime),
      ]);
      await replayQueue(activeRuntime);
    },
    [
      channel,
      draftLines.length,
      loadCommercialTerms,
      loadLayout,
      loadMenu,
      loadOpenOrders,
      replayQueue,
      runtimeRef,
      setNotice,
    ]
  );

  function terminalRecovery() {
    setEnrollmentState('unrecoverable');
    setNotice({
      tone: 'danger',
      message: 'Local POS data could not be recovered. Re-enroll or clear site data to continue.',
    });
  }
  function clearLockedWorkspace() {
    setDraftMenu(null);
    setOrderMenu(null);
    setOrder(null);
    setCheckoutOrderId(null);
    setOpenOrders([]);
    setLayout(null);
    setLayoutState('idle');
    setCommercialTerms(null);
    clearDeliveryState();
  }

  useEffect(() => {
    lifecycleRef.current = {
      onEstablish: async (established) => {
        offlineRuntime.current?.close();
        const local = new PosOfflineRuntime(
          {
            organizationId: established.organizationId,
            branchId: established.branchId,
            deviceId: established.deviceId,
          },
          isPosStoreSupported() ? createIndexedDbDriver() : createMemoryDriver()
        );
        offlineRuntime.current = local;
        const hydration = await local.hydrate();
        if (hydration === 'unrecoverable') {
          local.close();
          offlineRuntime.current = null;
          terminalRecovery();
          return false;
        }
        syncQueue();
        return true;
      },
      onReady: (activeRuntime) => loadUnlockedWorkspace(activeRuntime),
      onUnlock: async (activeRuntime) => {
        await offlineRuntime.current?.resume();
        await loadUnlockedWorkspace(activeRuntime);
      },
      onLock: () => clearLockedWorkspace(),
      onSwitch: () => clearDeliveryState(),
      onClear: () => clearWorkspace(),
    };
  });

  useEffect(() => {
    const update = () => {
      if (navigator.onLine && runtime?.state === 'UNLOCKED') void replayQueue(runtime);
    };
    const visible = () => {
      if (document.visibilityState === 'visible') update();
    };
    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [replayQueue, runtime]);

  async function mutate(
    path: string,
    body: Record<string, unknown>,
    success: string,
    refreshOrder = true
  ) {
    if (!runtime || pending) return false;
    // A manager may have to enter a fresh code on retry. Keep the same void intent.
    const payload = JSON.stringify(body, (key, value) => (key === 'secret' ? undefined : value));
    const intent = `mutation:${path}:${payload}`;
    setPending(path);
    setNotice(null);
    try {
      await request<unknown>(`/api/restaurant/orders/${path}`, {
        method: 'POST',
        headers: {
          ...authHeaders(runtime, true),
          'Idempotency-Key': keyFor(intent),
        },
        body: JSON.stringify(body),
      });
      idempotencyKeys.current.delete(intent);
      setNotice({ tone: 'success', message: success });
      if (refreshOrder && order) await loadDetail(order.id, runtime, false);
      if (!refreshOrder) {
        setOrder(null);
        setOrderMenu(null);
      }
      await Promise.all([loadOpenOrders(runtime, false), loadLayout(runtime)]);
      return true;
    } catch (error) {
      if (isDefinitiveMutationFailure(error)) idempotencyKeys.current.delete(intent);
      handleError(error);
      return false;
    } finally {
      setPending(null);
    }
  }

  function clearDraft() {
    setDraftRevision((revision) => revision + 1);
    setDraftLines([]);
    setTableIds([]);
    setCovers('');
    setSectionId('');
    clearDeliveryState();
  }

  const selectedDeliveryZone = deliveryZones.find((zone) => zone.id === deliveryZoneId);
  const deliverySubtotal =
    channel === 'DELIVERY' && selectedDeliveryZone && draftLines.length
      ? quoteDraftSubtotal(
          draftLines.map((line) => ({
            id: line.lineId,
            unitPrice: line.quotedUnitPrice,
            quantity: line.quantity,
            modifierDeltas: line.quotedModifiers.map((modifier) => modifier.priceDelta),
          }))
        )
      : null;
  const deliveryMinimumMessage =
    selectedDeliveryZone &&
    deliverySubtotal &&
    compare(deliverySubtotal, selectedDeliveryZone.minimumSubtotal) < 0
      ? `Item subtotal ${deliverySubtotal} is below the delivery minimum of ${selectedDeliveryZone.minimumSubtotal}. Add more items before opening the order.`
      : null;

  async function openOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!runtime || !draftMenu || order || pending) return;
    if (channel === 'DELIVERY' && (!selectedDeliveryZone || deliveryMinimumMessage)) return;
    const body = {
      channel,
      publicationId: draftMenu.publicationId,
      ...(channel === 'DELIVERY' && deliveryCustomer
        ? { customerId: deliveryCustomer.customerId }
        : {}),
      ...(channel === 'DINE_IN' && tableIds.length ? { tableIds } : {}),
      ...(covers ? { coverCount: Number.parseInt(covers, 10) } : {}),
      ...(channel === 'DINE_IN' && sectionId ? { sectionId } : {}),
    };
    setPending('open');
    setNotice(null);
    try {
      if (channel === 'DELIVERY') {
        if (!navigator.onLine)
          throw new Error('Delivery orders require a connection and cannot be saved offline.');
        if (!deliveryCustomer || !deliveryAddressId || !deliveryZoneId)
          throw new Error('Select a customer, saved address, and active delivery zone.');
        if (draftLines.length === 0)
          throw new Error('Add at least one item before sending delivery.');
        const intent = `delivery-open:${draftRevision}:${JSON.stringify(body)}`;
        const opened = await request<{ orderId: string; orderNumber: number }>(
          '/api/restaurant/orders/open',
          {
            method: 'POST',
            headers: { ...authHeaders(runtime, true), 'Idempotency-Key': keyFor(intent) },
            body: JSON.stringify(body),
          }
        );
        for (const line of draftLines) {
          const lineBody = {
            orderId: opened.orderId,
            menuItemId: line.menuItemId,
            quantity: line.quantity,
            course: line.course,
            seatNumber: line.seatNumber,
            modifierOptionIds: line.modifierOptionIds,
          };
          await request('/api/restaurant/orders/add-item', {
            method: 'POST',
            headers: {
              ...authHeaders(runtime, true),
              'Idempotency-Key': keyFor(`delivery-line:${opened.orderId}:${line.lineId}`),
            },
            body: JSON.stringify(lineBody),
          });
        }
        await request('/api/restaurant/orders/delivery/attach', {
          method: 'POST',
          headers: {
            ...authHeaders(runtime, true),
            'Idempotency-Key': keyFor(`delivery-attach:${opened.orderId}`),
          },
          body: JSON.stringify({
            orderId: opened.orderId,
            customerId: deliveryCustomer.customerId,
            addressId: deliveryAddressId,
            zoneId: deliveryZoneId,
            ...(deliveryInstructions.trim() ? { instructions: deliveryInstructions.trim() } : {}),
          }),
        });
        idempotencyKeys.current.delete(intent);
        clearDraft();
        setNotice({
          tone: 'success',
          message: `Delivery order ${opened.orderNumber} opened and fulfillment attached.`,
        });
        await Promise.all([
          loadDetail(opened.orderId, runtime, false),
          loadOpenOrders(runtime, false),
        ]);
        return;
      }
      if (navigator.onLine) {
        // Online, a composed draft is opened directly and becomes the active order;
        // only an offline draft goes through the local queue.
        const intent = `open:${draftRevision}:${JSON.stringify(body)}`;
        const data = await request<{ orderId: string; orderNumber: number }>(
          '/api/restaurant/orders/open',
          {
            method: 'POST',
            headers: {
              ...authHeaders(runtime, true),
              'Idempotency-Key': keyFor(intent),
            },
            body: JSON.stringify(body),
          }
        );
        for (const line of draftLines) {
          await request('/api/restaurant/orders/add-item', {
            method: 'POST',
            headers: {
              ...authHeaders(runtime, true),
              'Idempotency-Key': keyFor(`open-line:${data.orderId}:${line.lineId}`),
            },
            body: JSON.stringify({
              orderId: data.orderId,
              menuItemId: line.menuItemId,
              quantity: line.quantity,
              course: line.course,
              seatNumber: line.seatNumber,
              modifierOptionIds: line.modifierOptionIds,
            }),
          });
        }
        idempotencyKeys.current.delete(intent);
        clearDraft();
        setNotice({ tone: 'success', message: `Order ${data.orderNumber} opened.` });
        await Promise.all([
          loadDetail(data.orderId, runtime, false),
          loadOpenOrders(runtime, false),
          loadLayout(runtime),
        ]);
        return;
      }
      const local = offlineRuntime.current;
      if (!local) throw new Error('Local POS storage is unavailable.');
      if (!runtime.operator || !runtime.composerProof)
        throw new Error('Reauthenticate before saving offline work.');
      const enqueued = await local.enqueue({
        deviceId: runtime.deviceId,
        composerStaffProfileId: runtime.operator.staffProfileId,
        composerProof: runtime.composerProof,
        catalogVersion: draftMenu.version ?? '',
        clientOriginAt: new Date().toISOString(),
        open: body,
        lines: draftLines.map((line) => ({
          menuItemId: line.menuItemId,
          quantity: line.quantity,
          course: line.course,
          seatNumber: line.seatNumber,
          modifierOptionIds: line.modifierOptionIds,
          quotedUnitPrice: line.quotedUnitPrice,
          quotedModifiers: line.quotedModifiers,
        })),
      });
      if (!enqueued.ok) throw new Error(enqueued.message);
      clearDraft();
      syncQueue();
      setNotice({ tone: 'success', message: 'Order saved to the queue.' });
      await replayQueue(runtime);
    } catch (error) {
      handleError(error);
    } finally {
      setPending(null);
    }
  }

  /** A resumed ticket is independent of any unsent check parked behind it. */
  function returnToDraft() {
    stateEpoch.current += 1;
    setOrder(null);
    setOrderMenu(null);
  }

  function refreshOrders(standalone = false) {
    if (!runtime || !navigator.onLine) return;
    void Promise.all([loadOpenOrders(runtime, standalone), loadLayout(runtime)]);
  }

  async function closeForPayment() {
    const activeOrder = order;
    if (!activeOrder || pending || closeInFlight.current) return;
    const finalizingDeliveredOrder = canCloseDeliveredOrder(activeOrder);
    if (finalizingDeliveredOrder) {
      closeInFlight.current = true;
      try {
        if (await mutate('close', { orderId: activeOrder.id }, 'Order closed.', false)) {
          returnToDraft();
        }
      } finally {
        closeInFlight.current = false;
      }
      return;
    }
    if (activeOrder.status === 'PAYMENT_PENDING') {
      setCheckoutOrderId(activeOrder.id);
      return;
    }
    if (await mutate('close', { orderId: activeOrder.id }, 'Order ready for payment.')) {
      setCheckoutOrderId(activeOrder.id);
    }
  }

  const busy = pending !== null;

  const state = {
    enrollmentHeading:
      enrollmentState === 'checking'
        ? 'Checking enrollment'
        : enrollmentState === 'unrecoverable'
          ? 'Local POS recovery required'
          : demo
            ? 'Demo entry required'
            : 'Enrollment required',
    enrollmentDescription:
      enrollmentState === 'checking'
        ? 'Verifying this browser with the server.'
        : enrollmentState === 'unrecoverable'
          ? 'Local POS data could not be safely recovered.'
          : demo
            ? 'Reopen the restaurant demo to start a fresh terminal session.'
            : 'Ask an administrator to enroll this browser from Restaurant Devices.',
    enrollmentTitle:
      enrollmentState === 'checking'
        ? 'Verifying browser'
        : enrollmentState === 'unrecoverable'
          ? 'Recovery required'
          : 'Not enrolled',
    enrollmentMessage:
      enrollmentState === 'checking'
        ? 'Please wait while the terminal credential is revalidated.'
        : enrollmentState === 'unrecoverable'
          ? 'The saved offline queue was not opened. Clear site data or re-enroll this browser before continuing.'
          : demo
            ? 'This demo terminal no longer has a usable access session.'
            : 'No usable browser enrollment was found. It may be missing, expired, or revoked.',
    operatorStatus: {
      status: 'active',
      label: runtime?.operator
        ? `${runtime?.operator.displayName} · ${runtime?.operator.role}`
        : 'Operator active',
    } satisfies ComponentProps<typeof StatusPill>,
    connectionStatus: {
      status: online ? 'online' : 'offline',
      tone: online ? 'success' : 'warning',
      label: online ? 'Online' : 'Offline',
    } satisfies ComponentProps<typeof StatusPill>,
    queueStatus: {
      status:
        queue?.replay === 'PAUSED_REAUTH'
          ? 'reauth'
          : reviewDrafts.length
            ? 'needs-review'
            : queuedCount
              ? 'queued'
              : 'queue-empty',
      tone: reviewDrafts.length || queuedCount ? 'warning' : 'neutral',
      label:
        queue?.replay === 'PAUSED_REAUTH'
          ? `Reauth · ${queuedCount} queued`
          : reviewDrafts.length
            ? 'Needs review'
            : `Queued ${queuedCount}`,
    } satisfies ComponentProps<typeof StatusPill>,
    selectedDeliveryZone,
    deliveryMinimumMessage,
    enrollmentState,
    operators,
    operatorId,
    operatorDirectoryState,
    operatorPin,
    channel,
    tableIds,
    covers,
    sectionId,
    customerQuery,
    deliveryCustomers,
    deliveryCustomer,
    deliveryAddresses,
    deliveryAddressId,
    deliveryZones,
    deliveryZoneId,
    deliveryInstructions,
    layout,
    layoutState,
    draftMenu,
    commercialTerms,
    openOrders,
    order,
    draftLines,
    draftRevision,
    hasDraft: !!(
      draftLines.length ||
      tableIds.length ||
      covers ||
      sectionId ||
      customerQuery ||
      deliveryInstructions
    ),
    pending,
    notice,
    online,
    queue,
    discardedCount,
    revoked,
    queuedCount,
    reviewDrafts,
    busy,
  };
  if (!runtime) return { ...state, runtime, workspace: null, controls: null };
  // Typed bindings keep transport and event handling out of the layout.
  const workspace = {
    unlock: unlock,
    changeOperator: ((event) =>
      setOperatorId(event.target.value)) satisfies ChangeEventHandler<HTMLSelectElement>,
    retryOperators: (() =>
      void loadOperators(runtime)) satisfies MouseEventHandler<HTMLButtonElement>,
    changePin: ((event) =>
      setOperatorPin(
        event.target.value.replace(/\D/g, '')
      )) satisfies ChangeEventHandler<HTMLInputElement>,
    operatorSwitchProps: {
      activeOperatorId: runtime.operator?.staffProfileId ?? '',
      operators: operators,
      pending: busy,
      onSwitch: switchOperator,
    } satisfies ComponentProps<typeof OperatorSwitch>,
    drawerPanelProps: {
      request: checkoutRequest,
      disabled: busy || !online,
    } satisfies ComponentProps<typeof DrawerPanel>,
    dayClosePanelProps: {
      request: checkoutRequest,
      actingOperatorId: runtime.operator?.staffProfileId ?? '',
      operators: operators
        .map((operator) => ({
          id: operator.staffProfileId,
          displayName: operator.displayName,
          role: operator.role,
          canSelfApprove: operator.canSelfApprove,
        }))
        .filter((operator) =>
          operators.some((source) => source.staffProfileId === operator.id && source.canApprove)
        ),
      disabled: busy || !online,
    } satisfies ComponentProps<typeof DayClosePanel>,
    refundPanelProps: {
      request: checkoutRequest,
      actingOperatorId: runtime.operator?.staffProfileId ?? '',
      demo: demo,
      operators: operators
        .filter((operator) => operator.canApprove)
        .map((operator) => ({
          id: operator.staffProfileId,
          displayName: operator.displayName,
          role: operator.role,
          canSelfApprove: operator.canSelfApprove,
        })),
      disabled: busy || !online,
    } satisfies ComponentProps<typeof RefundPanel>,
    lockTerminal: (() => void lock()) satisfies MouseEventHandler<HTMLButtonElement>,
    retryQueuedOrders: (() =>
      void replayQueue(runtime).then(() => {
        // An operator can click while an automatic online replay is still folding its
        // lost response into storage. Queue one explicit pass after that single-flight
        // attempt so the stable idempotency key is actually retried.
        return replayQueue(runtime);
      })) satisfies MouseEventHandler<HTMLButtonElement>,
    sendReviewedOrder: (draftId: string, displayedReview: PosDraftReview | null) =>
      (async () => {
        if (busy) return;
        setPending('review');
        try {
          const result = await offlineRuntime.current?.resolveReview(
            draftId,
            'REPLAY',
            displayedReview
          );
          syncQueue();
          if (result === 'CATALOG_REQUIRED') {
            await offlineRuntime.current?.restoreReviewCatalog(draftId, (channel, publicationId) =>
              request<EffectiveMenu>(effectiveMenuPath(channel, publicationId), {
                headers: authHeaders(runtime),
              })
            );
          }
          syncQueue();
          if (result !== 'APPLIED') {
            setNotice({
              tone: 'warning',
              message:
                'This order changed. Nothing was sent. Review the updated item and prices before sending deliberately again.',
            });
            return;
          }
          setNotice(null);
          await replayQueue(runtime);
        } catch (error) {
          handleError(error);
        } finally {
          setPending(null);
        }
      }) satisfies MouseEventHandler<HTMLButtonElement>,
    discardReviewedOrder: (draft: (typeof reviewDrafts)[number]) =>
      (async () => {
        await offlineRuntime.current?.resolveReview(draft.draftId, 'DISCARD', draft.review);
        syncQueue();
      }) satisfies MouseEventHandler<HTMLButtonElement>,
    openOrder: openOrder,
    changeChannel: ((event) => {
      const next = event.target.value as Channel;
      if (next !== 'DELIVERY') clearDeliveryState();
      setChannel(next);
      if (next !== 'DINE_IN') {
        setTableIds([]);
        setSectionId('');
      }
      if (next === 'DELIVERY' && runtime) {
        setDeliveryCustomers([]);
        const boundary = captureDeliveryBoundary(
          runtime,
          deliveryCustomerBoundary.current?.customerId ?? null
        );
        void request<{ zones: DeliveryZone[] }>('/api/restaurant/orders/delivery/zones', {
          headers: authHeaders(runtime),
        })
          .then(({ zones }) => {
            if (!deliveryBoundaryIsCurrent(boundary)) return;
            setDeliveryZones(zones);
            setDeliveryZoneId(zones[0]?.id ?? '');
          })
          .catch((error) => {
            if (deliveryBoundaryIsCurrent(boundary)) handleError(error);
          });
      }
      void loadMenu(next);
    }) satisfies ChangeEventHandler<HTMLSelectElement>,
    changeCustomerQuery: ((event) => {
      // An edited search must not authorize an order for a now-hidden guest.
      clearDeliveryState();
      setCustomerQuery(event.target.value);
    }) satisfies ChangeEventHandler<HTMLInputElement>,
    searchCustomers: (() => {
      const query = customerQuery.trim();
      const boundary = captureDeliveryBoundary(
        runtime,
        deliveryCustomerBoundary.current?.customerId ?? null
      );
      void request<{ customers: DeliveryCustomer[] }>(
        `/api/restaurant/orders/customer/search?query=${encodeURIComponent(query)}`,
        { headers: authHeaders(runtime) }
      )
        .then(({ customers }) => {
          if (deliveryBoundaryIsCurrent(boundary)) {
            setDeliveryCustomers(customers);
          }
        })
        .catch((error) => {
          if (deliveryBoundaryIsCurrent(boundary)) handleError(error);
        });
    }) satisfies MouseEventHandler<HTMLButtonElement>,
    selectCustomer: (customer: (typeof deliveryCustomers)[number]) =>
      (() => {
        stateEpoch.current += 1;
        if (deliveryCustomerBoundary.current?.customerId !== customer.customerId) {
          setDeliveryInstructions('');
          setDeliveryZones([]);
          setDeliveryZoneId('');
        }
        setDeliveryCustomer(customer);
        deliveryCustomerBoundary.current = customer;
        setDeliveryAddresses([]);
        setDeliveryAddressId('');
        const boundary = captureDeliveryBoundary(runtime, customer.customerId);
        void request<{ zones: DeliveryZone[] }>('/api/restaurant/orders/delivery/zones', {
          headers: authHeaders(runtime),
        })
          .then(({ zones }) => {
            if (!deliveryBoundaryIsCurrent(boundary)) return;
            setDeliveryZones(zones);
            setDeliveryZoneId(zones[0]?.id ?? '');
          })
          .catch((error) => {
            if (deliveryBoundaryIsCurrent(boundary)) handleError(error);
          });
        void request<{ addresses: DeliveryAddress[] }>(
          `/api/restaurant/orders/delivery/addresses?customerId=${encodeURIComponent(customer.customerId)}`,
          { headers: authHeaders(runtime) }
        )
          .then(({ addresses }) => {
            if (!deliveryBoundaryIsCurrent(boundary)) return;
            setDeliveryAddresses(addresses);
            setDeliveryAddressId(
              addresses.find((address) => address.isDefault)?.id ?? addresses[0]?.id ?? ''
            );
          })
          .catch((error) => {
            if (deliveryBoundaryIsCurrent(boundary)) handleError(error);
          });
      }) satisfies MouseEventHandler<HTMLButtonElement>,
    changeDeliveryAddress: ((event) =>
      setDeliveryAddressId(event.target.value)) satisfies ChangeEventHandler<HTMLSelectElement>,
    changeDeliveryZone: ((event) =>
      setDeliveryZoneId(event.target.value)) satisfies ChangeEventHandler<HTMLSelectElement>,
    changeDeliveryInstructions: ((event) =>
      setDeliveryInstructions(event.target.value)) satisfies ChangeEventHandler<HTMLInputElement>,
    toggleTable: (table: NonNullable<TerminalLayout>['floors'][number]['tables'][number]) =>
      (() =>
        setTableIds((current) =>
          current.includes(table.id)
            ? current.filter((id) => id !== table.id)
            : [...current, table.id]
        )) satisfies ChangeEventHandler<HTMLInputElement>,
    changeCovers: ((event) =>
      setCovers(event.target.value)) satisfies ChangeEventHandler<HTMLInputElement>,
    changeSection: ((event) =>
      setSectionId(event.target.value)) satisfies ChangeEventHandler<HTMLSelectElement>,
    removeDraftLine: (line: (typeof draftLines)[number]) =>
      (() =>
        setDraftLines((current) =>
          current.filter((item) => item.lineId !== line.lineId)
        )) satisfies MouseEventHandler<HTMLButtonElement>,
    adjustDraftQuantity: (lineId: string, delta: number) =>
      (() =>
        setDraftLines((current) =>
          current.map((item) =>
            item.lineId === lineId
              ? { ...item, quantity: Math.max(1, item.quantity + delta) }
              : item
          )
        )) satisfies MouseEventHandler<HTMLButtonElement>,
    discardDraft: (() => {
      clearDraft();
      setNotice({ tone: 'neutral', message: 'Draft discarded.' });
    }) satisfies MouseEventHandler<HTMLButtonElement>,
    startNewCheck: (() => {
      if (!order || busy) return;
      returnToDraft();
      refreshOrders();
      setNotice({
        tone: 'neutral',
        message: `Order #${order.orderNumber} is still in Open orders.`,
      });
    }) satisfies MouseEventHandler<HTMLButtonElement>,
    refreshOrders: (() => refreshOrders(true)) satisfies MouseEventHandler<HTMLButtonElement>,
    selectOrder: (openOrder: (typeof openOrders)[number]) =>
      (() => void loadDetail(openOrder.id)) satisfies MouseEventHandler<HTMLButtonElement>,
    menuGridProps: {
      menu: order ? orderMenu : draftMenu,
      orderNumber: order?.orderNumber,
      pending: order ? busy || !online : busy,
      onAdd: (input: AddMenuItemInput) => {
        if (!order) {
          const item = draftMenu?.sections
            .flatMap((section) => section.items)
            .find((candidate) => candidate.id === input.menuItemId);
          if (!item?.price) return;
          const quotedUnitPrice = item.price;
          const quotedModifiers = (item.modifierGroups ?? [])
            .flatMap((group) => group.options)
            .filter((option) => input.modifierOptionIds.includes(option.id))
            .map((option) => ({ optionId: option.id, priceDelta: option.priceDelta }));
          setDraftLines((current) => [
            ...current,
            {
              ...input,
              lineId: browserUuid(),
              name: item.displayName ?? item.product.name,
              quotedUnitPrice,
              quotedModifiers,
            },
          ]);
          setNotice({
            tone: 'success',
            message: `${item.displayName ?? item.product.name} added locally. No request was sent.`,
          });
          return;
        }
        void mutate('add-item', { orderId: order.id, ...input }, 'Item added.');
      },
    } satisfies ComponentProps<typeof MenuGrid>,
    orderTicketPanelProps: {
      order: order,
      actingOperatorId: runtime.operator?.staffProfileId ?? '',
      operators: operators.map((operator) => ({
        id: operator.staffProfileId,
        displayName: operator.displayName,
        role: operator.role,
        canSelfApprove: operator.canSelfApprove,
      })),
      pending: busy || !online,
      tables: layout?.floors.flatMap((floor) =>
        floor.tables.map((table) => ({
          id: table.id,
          label: `${floor.name} · ${table.code}`,
          occupied: table.occupied,
          activeOrderIds: table.activeOrderIds,
        }))
      ),
      onHold: (course) =>
        order && void mutate('hold', { orderId: order.id, course }, `Course ${course} held.`),
      onFire: (course) =>
        order && void mutate('fire', { orderId: order.id, course }, `Course ${course} fired.`),
      onSend: () => order && void mutate('fire', { orderId: order.id }, 'Order sent to kitchen.'),
      onReprint: (ticketId) =>
        order && void mutate('reprint-kot', { orderId: order.id, ticketId }, 'KOT reprint queued.'),
      onServed: (itemId) =>
        order && void mutate('mark-served', { orderId: order.id, itemId }, 'Item marked served.'),
      onRemake: (itemId, reason) =>
        order && void mutate('remake', { orderId: order.id, itemId, reason }, 'Remake requested.'),
      onVoid: (input: VoidItemInput) =>
        order
          ? mutate('void', { orderId: order.id, ...input }, 'Item voided.')
          : Promise.resolve(false),
      onMove: (fromTableId, toTableId) =>
        order &&
        void mutate('move-table', { orderId: order.id, fromTableId, toTableId }, 'Order moved.'),
      onMerge: (nextTableIds) =>
        order &&
        void mutate(
          'merge-tables',
          { orderId: order.id, tableIds: nextTableIds },
          'Tables merged.'
        ),
      onClose: () => void closeForPayment(),
      onCollectPayment: () => order && setCheckoutOrderId(order.id),
    } satisfies ComponentProps<typeof OrderTicketPanel>,
    checkoutPanelProps: {
      open: checkoutOrderId !== null,
      orderId: checkoutOrderId,
      request: checkoutRequest,
      connected: online,
      actingOperatorId: runtime.operator?.staffProfileId ?? '',
      operators: operators
        .filter((operator) => operator.canApprove)
        .map((operator) => ({
          id: operator.staffProfileId,
          displayName: operator.displayName,
          role: operator.role,
          canSelfApprove: operator.canSelfApprove,
        })),
      onClose: ({ settled }) => {
        setCheckoutOrderId(null);
        if (settled) {
          returnToDraft();
          setNotice({ tone: 'success', message: 'Payment complete.' });
          refreshOrders();
        }
      },
    } satisfies ComponentProps<typeof CheckoutPanel>,
  };
  const controls = {
    operatorIdProps: {
      id: 'operator-id',
      required: true,
      autoComplete: 'username',
      value: operatorId,
      onChange: workspace.changeOperator,
      disabled: busy || operatorDirectoryState !== 'ready' || operators.length === 0,
    } satisfies ComponentProps<'select'>,
    operatorPinProps: {
      id: 'operator-pin',
      type: 'password',
      required: true,
      inputMode: 'numeric',
      pattern: '[0-9]{4,8}',
      minLength: 4,
      maxLength: 8,
      autoComplete: 'current-password',
      value: operatorPin,
      onChange: workspace.changePin,
    } satisfies ComponentProps<typeof Input>,
    orderChannelProps: {
      id: 'order-channel',
      value: channel,
      disabled: busy,
      onChange: workspace.changeChannel,
    } satisfies ComponentProps<'select'>,
    deliveryCustomerSearchProps: {
      id: 'delivery-customer-search',
      value: customerQuery,
      onChange: workspace.changeCustomerQuery,
      placeholder: 'Search by name',
      autoComplete: 'off',
    } satisfies ComponentProps<typeof Input>,
    deliveryAddressProps: {
      id: 'delivery-address',
      value: deliveryAddressId,
      onChange: workspace.changeDeliveryAddress,
    } satisfies ComponentProps<'select'>,
    deliveryZoneProps: {
      id: 'delivery-zone',
      value: deliveryZoneId,
      onChange: workspace.changeDeliveryZone,
    } satisfies ComponentProps<'select'>,
    deliveryInstructionsProps: {
      id: 'delivery-instructions',
      value: deliveryInstructions,
      onChange: workspace.changeDeliveryInstructions,
      maxLength: 500,
      autoComplete: 'off',
    } satisfies ComponentProps<typeof Input>,
    orderCoversProps: {
      id: 'order-covers',
      type: 'number',
      min: 0,
      inputMode: 'numeric',
      value: covers,
      onChange: workspace.changeCovers,
    } satisfies ComponentProps<typeof Input>,
    orderSectionProps: {
      id: 'order-section',
      value: sectionId,
      onChange: workspace.changeSection,
      disabled: busy || layoutState !== 'ready',
    } satisfies ComponentProps<'select'>,
  };
  return { ...state, runtime, workspace, controls };
}

export type PosRuntime = ReturnType<typeof usePosRuntime>;
