'use client';

import { useRef, useState, type Ref } from 'react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/routers/_app';
import Link from 'next/link';
import { trpc } from '@/lib/trpc';
import type { ReviewReleaseState } from '@/lib/pharmacy/review-release';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { QueueActions, type ReviewKind } from './queue-actions';
import { AccessDeniedState, LoadFailedState, WorkspaceState, isAccessDenied } from './field';

const billLabels = {
  OPEN: 'Open bill',
  HELD: 'Bill on hold',
  QUOTATION: 'Quotation',
  COMPLETED: 'Completed bill',
  VOID: 'Voided bill',
};

function ReleaseStatus({ release }: { release: ReviewReleaseState }) {
  return (
    <StatusPill
      status={release}
      tone={release === 'refused' ? 'danger' : release === 'signed' ? 'success' : undefined}
    />
  );
}

type ReviewItem =
  inferRouterOutputs<AppRouter>['pharmacyDispensing']['reviewQueue']['items'][number];

function ReviewList({
  title,
  items,
  activeId,
  activeButtonRef,
  pending,
  onSelect,
}: {
  title: string;
  items: ReviewItem[];
  activeId: string;
  activeButtonRef: Ref<HTMLButtonElement>;
  pending: boolean;
  onSelect: (item: ReviewItem, button: HTMLButtonElement) => void;
}) {
  return (
    <SectionCard title={title}>
      <ul aria-label={title} className="grid max-h-64 gap-2 overflow-y-auto p-1 lg:max-h-96">
        {items.map((item, index) => (
          <li key={item.id} className="min-w-0">
            <button
              type="button"
              ref={item.id === activeId ? activeButtonRef : undefined}
              disabled={pending}
              onClick={(event) => onSelect(item, event.currentTarget)}
              className="min-h-16 w-full rounded-sm border border-border-subtle p-3 text-left wrap-anywhere outline-none hover:border-border-strong focus-visible:ring-3 focus-visible:ring-ring/40 disabled:cursor-not-allowed aria-current:border-border-strong aria-current:bg-muted"
              aria-current={item.id === activeId}
            >
              <span className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-mono text-xs text-text-muted">
                  {item.awaitingReview
                    ? `#${index + 1}`
                    : item.billStatus && billLabels[item.billStatus]}
                </span>
                <ReleaseStatus release={item.release} />
              </span>
              <span className="block font-semibold text-text-strong">
                {item.line.medicine.productName}
              </span>
              <span className="block text-xs text-text-muted">
                {item.line.prescription.patient.displayName}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {items.length === 0 ? <p className="text-sm text-text-muted">No reviews waiting.</p> : null}
    </SectionCard>
  );
}

export function PharmacistQueueConsole() {
  const utils = trpc.useUtils();
  const queue = trpc.pharmacyDispensing.reviewQueue.useQuery();
  // Keep the selected identity when a refresh removes it; never fall through to another patient.
  const [selected, setSelected] = useState<ReviewItem | null>(null);
  const [dirtyId, setDirtyId] = useState<string | null>(null);
  const [switchTarget, setSwitchTarget] = useState<ReviewItem | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const pendingRef = useRef<string | null>(null);
  const activeButtonRef = useRef<HTMLButtonElement | null>(null);
  const switchButtonRef = useRef<HTMLButtonElement | null>(null);
  const actionsRef = useRef<HTMLDivElement | null>(null);
  const stayRef = useRef<HTMLButtonElement | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const decide = trpc.pharmacyDispensing.decideReview.useMutation();
  const waiting = queue.data?.items.filter((item) => item.awaitingReview) ?? [];
  const history = queue.data?.items.filter((item) => !item.awaitingReview).reverse() ?? [];
  const first = waiting[0] ?? history[0];
  if (!selected && first) setSelected(first);
  const current = queue.data?.items.find((item) => item.id === selected?.id);
  const active = current ?? selected;

  function select(item: ReviewItem, button: HTMLButtonElement) {
    if (pendingRef.current || item.id === active?.id) return;
    if (dirtyId === active?.id) {
      switchButtonRef.current = button;
      setSwitchTarget(item);
    } else setSelected(item);
  }

  async function act(reviewItemId: string, kind: ReviewKind, reason?: string) {
    if (
      pendingRef.current ||
      !current ||
      current.id !== reviewItemId ||
      queue.error ||
      refreshFailed
    ) {
      throw new Error('This review is unavailable. Reload the queue before recording a decision.');
    }
    pendingRef.current = reviewItemId;
    setPendingId(reviewItemId);
    try {
      await decide.mutateAsync({ reviewItemId, kind, reason });
      // A refresh failure must not turn a confirmed write into a retryable decision draft.
      try {
        await utils.pharmacyDispensing.reviewQueue.invalidate();
      } catch {
        setRefreshFailed(true);
      }
    } finally {
      pendingRef.current = null;
      setPendingId(null);
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Pharmacy · Pharmacist review"
        heading="Pharmacist queue"
        description="Take the requests in the order they came in, write down your decision, then sign to release the medicine."
      />
      {queue.isLoading ? (
        <WorkspaceState title="Loading review queue">
          Checking pharmacist-required lines.
        </WorkspaceState>
      ) : null}
      {queue.error ? (
        isAccessDenied(queue.error) ? (
          <AccessDeniedState title="You do not have pharmacist review access" />
        ) : (
          <LoadFailedState
            title="Review queue could not be loaded"
            onRetry={() => void queue.refetch()}
          />
        )
      ) : null}
      {queue.data?.items.length === 0 ? (
        <WorkspaceState title="Queue clear">
          <p>No medicine lines are waiting for pharmacist review.</p>
          <p className="mt-2">
            Review records link prescription lines to sale lines. Controlled sales recorded at the
            Counter create a review record here.
          </p>
          <Link
            href="/pharmacy/counter"
            className={buttonVariants({ variant: 'outline', size: 'touch', className: 'mt-4' })}
          >
            Go to Counter
          </Link>
        </WorkspaceState>
      ) : null}
      {queue.data && active ? (
        <div className="grid items-start gap-6 lg:grid-cols-[18rem_minmax(0,1fr)] lg:grid-rows-[auto_1fr]">
          <ReviewList
            title="Waiting"
            items={waiting}
            activeId={active.id}
            activeButtonRef={activeButtonRef}
            pending={pendingId !== null}
            onSelect={select}
          />
          <SectionCard
            className="wrap-anywhere lg:row-span-2"
            title={active.line.medicine.productName}
            titleLevel={2}
            eyebrow={active.billStatus && billLabels[active.billStatus]}
            actions={<ReleaseStatus release={active.release} />}
          >
            <dl className="mb-5 grid gap-4 border-b border-border-subtle pb-5 sm:grid-cols-3">
              <div>
                <dt className="font-mono text-xs text-text-muted uppercase">Patient</dt>
                <dd className="mt-1 font-medium">{active.line.prescription.patient.displayName}</dd>
              </div>
              <div>
                <dt className="font-mono text-xs text-text-muted uppercase">Prescriber</dt>
                <dd className="mt-1">{active.line.prescription.prescriber.name}</dd>
              </div>
              <div>
                <dt className="font-mono text-xs text-text-muted uppercase">Directions</dt>
                <dd className="mt-1">{active.line.directions}</dd>
              </div>
            </dl>
            {active.decisions.length ? (
              <ol className="mb-5 space-y-2" aria-label="Decision history">
                {active.decisions.map((decision) => (
                  <li key={decision.id} className="flex items-start justify-between gap-3 text-sm">
                    <StatusPill status={decision.kind} />
                    <span className="text-right text-text-muted">
                      {decision.reason ??
                        (decision.kind === 'SIGN' ? 'Signed release' : 'Recorded')}
                    </span>
                  </li>
                ))}
              </ol>
            ) : null}
            {!current ? (
              <WorkspaceState title="Selected review is no longer in the queue">
                {pendingId === active.id
                  ? 'Waiting for the decision on this item to finish. Selection is locked.'
                  : 'This item cannot accept another decision. Select a waiting item to continue.'}
              </WorkspaceState>
            ) : null}
            <div ref={actionsRef} tabIndex={-1}>
              <QueueActions
                key={active.id}
                release={active.release}
                canApprove={active.requestedByUserId !== queue.data.currentUserId}
                pending={pendingId === active.id}
                disabled={!current || !!queue.error || refreshFailed}
                onDirtyChange={(dirty) =>
                  setDirtyId((id) => (dirty ? active.id : id === active.id ? null : id))
                }
                onAction={(kind, reason) => act(active.id, kind, reason)}
              />
            </div>
            {refreshFailed ? (
              <p role="status" className="mt-3 text-sm text-text-muted">
                Decision recorded. Reload the queue before the next decision.
              </p>
            ) : null}
          </SectionCard>
          {history.length ? (
            <ReviewList
              title="Review history"
              items={history}
              activeId={active.id}
              activeButtonRef={activeButtonRef}
              pending={pendingId !== null}
              onSelect={select}
            />
          ) : null}
        </div>
      ) : null}
      <Dialog
        open={switchTarget !== null}
        onOpenChange={(open) => {
          if (!open) setSwitchTarget(null);
        }}
      >
        <DialogContent
          showCloseButton={false}
          initialFocus={stayRef}
          finalFocus={() =>
            switchButtonRef.current?.isConnected
              ? switchButtonRef.current
              : (activeButtonRef.current ?? actionsRef.current)
          }
        >
          <DialogHeader>
            <DialogTitle>Discard this review draft?</DialogTitle>
            <DialogDescription>
              Switching items will discard the unsent review for{' '}
              {active?.line.prescription.patient.displayName} ({active?.line.medicine.productName}),
              including its reason and counselling checks.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button ref={stayRef} variant="outline" onClick={() => setSwitchTarget(null)}>
              Stay
            </Button>
            <Button
              variant="destructive"
              disabled={
                pendingId !== null ||
                !queue.data?.items.some((item) => item.id === switchTarget?.id)
              }
              onClick={() => {
                if (pendingRef.current || !switchTarget) return;
                const target = queue.data?.items.find((item) => item.id === switchTarget.id);
                if (!target) return;
                setSelected(target);
                setDirtyId(null);
                setSwitchTarget(null);
              }}
            >
              Discard and switch
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
