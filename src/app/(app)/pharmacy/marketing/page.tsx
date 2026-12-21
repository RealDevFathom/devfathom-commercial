import { readAskFathomAvailability } from '@/lib/ai/ask-fathom-settings';
import { approvalSecretKindFor } from '@/lib/approval-authenticator';
import { SelectField as StudioSelect } from '@/components/ui/select-field';
import { browserUuid } from '@/lib/browser-uuid';
import { GrowthPanel } from './growth-panel';
import { BasketPanel } from './basket-panel';
import { ProfilePanel } from './profile-panel';
import { VoucherPanel } from './voucher-panel';
import Link from 'next/link';
import { TRPCError } from '@trpc/server';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { hasModule } from '@/lib/entitlements';
import {
  canReadPharmacyFinancialReports,
  canReadPharmacyOperationalReports,
} from '@/lib/pharmacy/finance-access';
import { pharmacyMarketingRouter } from '@/server/routers/pharmacy-marketing';
import { createTRPCContext, type TRPCContext } from '@/server/trpc';
import { MarketingActionForm } from './action-form';
import {
  localDateTimeLabel,
  recentCompletedDays,
  timeZoneLabel,
} from '@/lib/pharmacy/marketing-dates';

export const metadata = { title: 'Marketing & growth · Pharmacy' };
const control =
  'mt-1 min-h-11 w-full rounded-md border border-input bg-surface-raised px-3 text-sm focus-visible:outline-2 focus-visible:outline-ring disabled:bg-muted disabled:text-text-muted';
const scalar = (value: string | string[] | undefined) =>
  typeof value === 'string' ? value : undefined;

async function canOpenWinBackPreview(ctx: TRPCContext) {
  const { session } = ctx;
  if (
    !session?.user.id ||
    session.user.role !== 'ADMIN' ||
    session.user.organizationId !== ctx.entitlements.organizationId ||
    !hasModule(ctx.entitlements, 'pharmacy-reports')
  )
    return false;
  const reportContext = { ...ctx, session };
  return (
    (await canReadPharmacyOperationalReports(reportContext)) &&
    (await canReadPharmacyFinancialReports(reportContext))
  );
}

async function loadWorkspace(params: Record<string, string | string[] | undefined>) {
  const ctx = await createTRPCContext();
  const caller = pharmacyMarketingRouter.createCaller(ctx);
  const branches = await caller.branches();
  const branchId = scalar(params.branch) ?? branches[0]?.id;
  if (!branchId) return null;
  const history = await caller.history({ branchId });
  const approvalKind = await approvalSecretKindFor(ctx.db, ctx.entitlements.organizationId);
  const campaignId = scalar(params.campaign);
  const review = campaignId ? await caller.review({ branchId, campaignId }) : null;
  const delivery = campaignId ? await caller.deliveryHistory({ branchId, campaignId }) : null;
  let growth = null;
  let growthUnavailable = false;
  try {
    growth = await caller.growthHistory({ branchId });
  } catch {
    growthUnavailable = true;
  }
  // Readiness is advisory. A policy read failure must never hide saved evidence or manual drafts.
  const readiness = growth
    ? await readAskFathomAvailability(ctx.db, ctx.entitlements.organizationId)
        .then(
          (check) =>
            check?.availability.unavailableReason ??
            (check?.availability.available ? null : ('UNKNOWN' as const))
        )
        .catch(() => 'UNKNOWN' as const)
    : undefined;
  let baskets = null;
  let basketsUnavailable = false;
  try {
    baskets = await caller.basketHistory({ branchId });
  } catch {
    basketsUnavailable = true;
  }
  // DEV-780: vouchers and the approvers offered for one above the value cap.
  let vouchers = null;
  let voucherApprovers: Awaited<ReturnType<typeof caller.voucherApprovers>> = [];
  let vouchersUnavailable = false;
  try {
    [vouchers, voucherApprovers] = await Promise.all([
      caller.vouchers({ branchId }),
      caller.voucherApprovers({ branchId }),
    ]);
  } catch {
    vouchersUnavailable = true;
  }
  // Marketing and the preview use the same active branch reach. Never guess a branch
  // for a repeated parameter or load customer data before the user opens Reports.
  const selectedBranch = Array.isArray(params.branch)
    ? undefined
    : branches.find((branch) => branch.id === branchId);
  return {
    winBackBranch:
      selectedBranch && (await canOpenWinBackPreview(ctx).catch(() => false))
        ? selectedBranch
        : null,
    approvalKind,
    branches,
    branchId,
    history,
    vouchers,
    voucherApprovers,
    vouchersUnavailable,
    review,
    delivery,
    growth,
    growthUnavailable,
    readiness,
    baskets,
    basketsUnavailable,
  };
}

export default async function PharmacyMarketingPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const heading = (
    <PageHeader
      eyebrowMuted
      className="[&_p]:text-text-body [&_[data-slot=eyebrow]]:text-text-body"
      eyebrow="Pharmacy"
      heading="Marketing & growth"
      description="Review retail outreach, prepare consented audiences, and track saved campaigns."
    />
  );
  let workspace: Awaited<ReturnType<typeof loadWorkspace>> = null;
  let failed = false;
  let denied = false;
  let deniedReason = '';
  try {
    workspace = await loadWorkspace(params);
  } catch (error) {
    failed = true;
    denied = error instanceof TRPCError && ['FORBIDDEN', 'UNAUTHORIZED'].includes(error.code);
    // Router denials name the single missing requirement and the next step.
    if (
      denied &&
      error instanceof TRPCError &&
      error.code === 'FORBIDDEN' &&
      error.message !== error.code
    ) {
      deniedReason = error.message;
    }
  }
  if (failed && denied) {
    // One plain card: what this is, who to ask, and a way back. No retry link,
    // because trying again cannot change a refusal.
    return (
      <div className="min-w-0 space-y-6">
        {heading}
        <SectionCard title="Marketing is not open to your role" titleLevel={2}>
          <p role="alert" className="text-sm text-text-body">
            {deniedReason ||
              'Marketing needs an owner account, the Pharmacy CRM licence and an active pharmacy branch. Ask your owner to open it for you.'}
          </p>
          <Link
            href="/pharmacy"
            className="mt-4 inline-flex min-h-11 items-center underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            Back to the dashboard
          </Link>
        </SectionCard>
      </div>
    );
  }
  if (failed) {
    return (
      <div className="min-w-0 space-y-6">
        {heading}
        <SectionCard title="Marketing could not be loaded" titleLevel={2}>
          <p role="alert" className="text-sm text-text-body">
            This page could not be loaded. Try again in a moment.
          </p>
          <Link
            href="/pharmacy/marketing"
            className="mt-4 inline-flex min-h-11 items-center underline focus-visible:outline-2 focus-visible:outline-ring"
          >
            Try again
          </Link>
        </SectionCard>
      </div>
    );
  }
  if (!workspace)
    return (
      <div className="min-w-0 space-y-6">
        {heading}
        <SectionCard title="No active branches" titleLevel={2}>
          Activate a pharmacy branch before preparing campaigns.
        </SectionCard>
      </div>
    );
  const {
    winBackBranch,
    approvalKind,
    branches,
    branchId,
    history,
    review,
    delivery,
    growth,
    growthUnavailable,
    readiness,
    baskets,
    basketsUnavailable,
    vouchers,
    voucherApprovers,
    vouchersUnavailable,
  } = workspace;
  const zone = history.timezone;
  const zoneLabel = timeZoneLabel(zone);
  const recent = recentCompletedDays(zone, 7);
  return (
    <div key={branchId} className="min-w-0 space-y-6">
      {heading}
      <SectionCard title="Workspace" titleLevel={2}>
        <form action="/pharmacy/marketing" className="flex flex-wrap items-end gap-4">
          <label className="min-w-0 flex-1 text-sm">
            Branch
            <StudioSelect className={control} name="branch" defaultValue={branchId}>
              {branches.map((branch) => (
                <option key={branch.id} value={branch.id}>
                  {branch.name}
                </option>
              ))}
            </StudioSelect>
          </label>
          <Button type="submit" className="min-h-11">
            Open branch
          </Button>
        </form>
        <p className="mt-4 text-sm text-text-muted">
          No customer messages are sent yet. Everything here is a practice run. Quiet hours, dates
          and send times below use {zoneLabel}.
        </p>
        {winBackBranch && (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Link
              href={`/pharmacy/reports?${new URLSearchParams({
                branch: winBackBranch.id,
                section: 'win-back-preview',
              })}`}
              prefetch={false}
              className={buttonVariants({ variant: 'outline', size: 'touch' })}
              aria-describedby="win-back-detail"
            >
              Win-back preview
            </Link>
            <p id="win-back-detail" className="text-sm text-text-muted wrap-anywhere">
              See who would receive each message at {winBackBranch.name}. This report is read-only.
            </p>
          </div>
        )}
      </SectionCard>
      <SectionCard title="Run due campaigns (practice)" titleLevel={2}>
        <p className="mb-3 text-sm text-text-muted">
          Run up to five approved campaigns that are due. Customer consent, quiet hours and sending
          limits still apply. Nothing runs by itself.
        </p>
        <MarketingActionForm
          branchId={branchId}
          operation="sandbox-due"
          label="Run due campaigns (practice)"
        >
          <fieldset className="space-y-2">
            <legend className="text-sm">Pick up to five prepared campaigns</legend>
            {history.campaigns
              .filter((campaign) => campaign.status === 'CAPTURED')
              .map((campaign) => (
                <label key={campaign.id} className="flex min-h-11 items-center gap-2 text-sm">
                  <input type="checkbox" name="campaignIds" value={campaign.id} />
                  {campaign.name}
                </label>
              ))}
          </fieldset>
          {/* Generated per page load: resubmitting this form replays the same batch safely. */}
          <input type="hidden" name="requestKey" value={browserUuid()} />
        </MarketingActionForm>
      </SectionCard>
      <GrowthPanel
        branchId={branchId}
        history={growth}
        readiness={readiness}
        locale={growth?.locale}
        unavailable={growthUnavailable}
        templates={history.templates}
        timeZone={zone}
      />
      <BasketPanel
        approvalKind={approvalKind}
        branchId={branchId}
        history={baskets}
        unavailable={basketsUnavailable}
        timeZone={zone}
      />
      <VoucherPanel
        approvalKind={approvalKind}
        branchId={branchId}
        vouchers={vouchers}
        approvers={voucherApprovers}
        unavailable={vouchersUnavailable}
        timeZone={zone}
      />
      <ProfilePanel branchId={branchId} />
      {review && (
        <SectionCard
          key={review.campaign.id}
          title={`Review: ${review.campaign.name}`}
          titleLevel={2}
        >
          <div className="space-y-4">
            <StatusPill
              className="text-text-body"
              status={review.campaign.status}
              label={review.campaign.status === 'CAPTURED' ? 'Prepared' : review.campaign.status}
            />
            <p className="whitespace-pre-wrap break-words text-sm">{review.template.body}</p>
            <p className="text-sm text-text-muted">
              Scheduled: {localDateTimeLabel(review.campaign.scheduledAt, zone)} ({zoneLabel}).
              Rules:{' '}
              {review.rules.all
                .map(
                  (rule) =>
                    `${rule.field === 'receiptCount' ? 'Completed receipts' : rule.field === 'churnScore' ? 'Stop-coming score (0–100, higher means more likely to stop)' : 'Days since last receipt'} ${rule.operator === 'gte' ? 'at least' : rule.operator === 'lte' ? 'at most' : 'equal to'} ${rule.value}`
                )
                .join('; ')}
              .
            </p>
            <p className="break-words text-sm text-text-muted">
              Quiet hours: {String(review.quietHours.startHour).padStart(2, '0')}:00–
              {String(review.quietHours.endHour).padStart(2, '0')}:00 ({history.timezone}). Maximum{' '}
              {review.frequencyCap.max} captures per customer over {review.frequencyCap.windowDays}{' '}
              days. Consent and caps are checked again at capture.
            </p>
            {review.campaign.status === 'DRAFT' && (
              <MarketingActionForm
                branchId={branchId}
                campaignId={review.campaign.id}
                operation="approve"
                label="Approve campaign"
              >
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" name="reviewed" required className="mt-1 size-5" />I
                  reviewed the copy, retail rules, schedule and frequency limits.
                </label>
              </MarketingActionForm>
            )}
            {review.campaign.status === 'APPROVED' && (
              <div className="grid gap-4 md:grid-cols-2">
                <MarketingActionForm
                  branchId={branchId}
                  campaignId={review.campaign.id}
                  operation="preview"
                  label="Preview audience"
                />
                <MarketingActionForm
                  branchId={branchId}
                  campaignId={review.campaign.id}
                  operation="capture"
                  label="Save prepared captures"
                />
              </div>
            )}
            {review.campaign.status === 'CAPTURED' && (
              <MarketingActionForm
                branchId={branchId}
                campaignId={review.campaign.id}
                operation="sandbox"
                label="Run practice send"
              >
                <input type="hidden" name="requestKey" value={browserUuid()} />
                <label className="block text-sm">
                  Practice result
                  <StudioSelect name="outcome" className={control} defaultValue="DELIVERED">
                    <option value="DELIVERED">Accepted and delivered (practice)</option>
                    <option value="REJECTED">Confirmed rejection</option>
                    <option value="TIMEOUT">Timed out — result unknown</option>
                    <option value="FAULT">Provider error — result unknown</option>
                  </StudioSelect>
                </label>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    name="retry"
                    className="mt-1 size-5"
                    disabled={!delivery?.attempts.some((attempt) => attempt.retryable)}
                  />
                  Retry confirmed rejections only. Pending, accepted and unknown attempts cannot
                  resend.
                </label>
              </MarketingActionForm>
            )}
          </div>
        </SectionCard>
      )}
      {delivery && (
        <SectionCard title="Practice send history" titleLevel={2}>
          <p className="text-sm text-text-body">
            Attempted: {delivery.attempted}. Simulated acceptance: {delivery.accepted}. Simulated
            delivery: {delivery.delivered}. Failed: {delivery.failed}. Unknown: {delivery.unknown}.
            Suppressed: {delivery.suppressed}.
          </p>
          <p className="mt-3 text-sm text-text-muted">
            Counts are practice attempts, including retries, not unique customers. Acceptance does
            not prove delivery. Unknown includes pending or conflicting evidence; resend is blocked.
            Only definite rejections qualify for retry, with consent, opt-out, caps and quiet hours
            checked again by the server. No unattended schedule is enabled here.
          </p>
          {!delivery.attempts.length ? (
            <p className="mt-3 text-sm">No dispatch attempts yet.</p>
          ) : (
            <ul className="mt-3 space-y-2 text-sm">
              {delivery.attempts.map((attempt) => (
                <li key={attempt.id}>
                  {attempt.provider} attempt {attempt.attemptNumber} ·{' '}
                  {localDateTimeLabel(attempt.reservedAt, zone)} ·{' '}
                  {attempt.contradictory
                    ? 'Conflicting evidence — resend blocked'
                    : attempt.delivered
                      ? 'Delivered'
                      : attempt.retryable
                        ? 'Confirmed rejection — retry available'
                        : attempt.suppressed
                          ? 'Suppressed'
                          : attempt.failed
                            ? 'Failed — resend blocked'
                            : attempt.accepted
                              ? 'Accepted; delivery unknown — resend blocked'
                              : 'Pending or unknown — resend blocked'}
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      )}
      <SectionCard title="Estimated receipt attribution" titleLevel={2}>
        <p className="mb-4 text-sm text-text-body">
          Save estimated links from actual receipts and verified Meta delivery. Practice sends never
          count. Returns reduce the reported amount. These are estimates and do not prove a message
          caused a sale.
        </p>
        <MarketingActionForm
          branchId={branchId}
          operation="attribution"
          label="Generate receipt links"
          timeZone={zone}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="block text-sm">
              First day
              <Input
                name="from"
                type="date"
                required
                defaultValue={recent.firstDay}
                max={recent.lastDay}
                className="mt-1 min-h-11"
              />
            </label>
            <label className="block text-sm">
              Last day
              <Input
                name="lastDay"
                type="date"
                required
                defaultValue={recent.lastDay}
                max={recent.lastDay}
                className="mt-1 min-h-11"
              />
            </label>
          </div>
          <p className="text-sm text-text-muted">Full days in {zoneLabel}.</p>
        </MarketingActionForm>
      </SectionCard>
      <SectionCard title="Campaign history" titleLevel={2}>
        {!history.campaigns.length ? (
          <p className="text-sm text-text-muted">
            No campaigns yet. Approve a template, then save your first draft below.
          </p>
        ) : (
          <div
            role="region"
            aria-label="Marketing campaigns"
            tabIndex={0}
            className="relative overflow-x-auto focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <table className="w-full text-left text-sm">
              <thead className="font-mono text-xs uppercase text-text-muted">
                <tr>
                  <th className="p-3">Campaign</th>
                  <th className="p-3">Status</th>
                  <th className="p-3">Scheduled ({zoneLabel})</th>
                  <th className="p-3">Review</th>
                </tr>
              </thead>
              <tbody>
                {history.campaigns.map((campaign) => (
                  <tr
                    key={campaign.id}
                    className="border-t border-border-subtle hover:bg-surface-sunken"
                  >
                    <td className="p-3">{campaign.name}</td>
                    <td className="p-3">
                      <StatusPill
                        className="text-text-body"
                        status={campaign.status}
                        label={campaign.status === 'CAPTURED' ? 'Prepared' : campaign.status}
                      />
                    </td>
                    <td className="whitespace-nowrap p-3 font-mono text-xs">
                      {localDateTimeLabel(campaign.scheduledAt, zone)}
                    </td>
                    <td className="p-3">
                      <Link
                        className="inline-flex min-h-11 items-center underline focus-visible:outline-2 focus-visible:outline-ring"
                        href={`/pharmacy/marketing?branch=${encodeURIComponent(branchId)}&campaign=${encodeURIComponent(campaign.id)}`}
                      >
                        Open<span className="sr-only"> {campaign.name}</span>
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-3 text-xs text-text-muted">
          Latest 50 campaigns. Prepared captures do not establish provider acceptance or delivery.
        </p>
      </SectionCard>
      <div className="grid items-start gap-6 xl:grid-cols-2">
        <SectionCard title="Approve a retail template" titleLevel={2}>
          <MarketingActionForm
            branchId={branchId}
            operation="template"
            label="Approve and save template"
          >
            <label className="block text-sm">
              Template name
              <Input className="mt-1 min-h-11" name="name" required maxLength={100} />
            </label>
            <label className="block text-sm">
              Message
              <textarea
                className={`${control} min-h-32 py-3`}
                name="body"
                required
                maxLength={1000}
                aria-describedby="marketing-copy-help"
              />
            </label>
            <p id="marketing-copy-help" className="text-sm text-text-muted">
              Use generic retail copy. Include “Reply STOP to opt out.” Exclude medicines, clinical
              claims and personal information.
            </p>
            <label className="flex items-start gap-2 text-sm">
              <input className="mt-1 size-5" type="checkbox" name="reviewed" required />I reviewed
              this template and approve its use.
            </label>
          </MarketingActionForm>
          <details className="mt-6 border-t border-border-subtle pt-4">
            <summary className="cursor-pointer text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">
              Get a generic AI draft
            </summary>
            <div className="mt-4">
              <MarketingActionForm
                branchId={branchId}
                operation="assist"
                label="Suggest unapproved copy"
              >
                <label className="block text-sm">
                  Occasion
                  <StudioSelect className={control} name="occasion">
                    <option value="WELCOME">Welcome</option>
                    <option value="STORE_UPDATE">Store update</option>
                    <option value="RETAIL_OFFER">Retail offer</option>
                  </StudioSelect>
                </label>
                <p className="text-sm text-text-muted">
                  Only this generic choice goes to the AI provider. Copy and review a suggestion
                  before approving it.
                </p>
              </MarketingActionForm>
            </div>
          </details>
        </SectionCard>
        <SectionCard title="Save a campaign draft" titleLevel={2}>
          <MarketingActionForm
            branchId={branchId}
            operation="draft"
            label="Save draft"
            disabled={!history.templates.length}
            timeZone={zone}
          >
            {!history.templates.length && (
              <p className="text-sm text-text-muted">
                Approve a template first to enable this form.
              </p>
            )}
            <label className="block text-sm">
              Campaign name
              <Input className="mt-1 min-h-11" name="name" required maxLength={100} />
            </label>
            <label className="block text-sm">
              Approved template
              <StudioSelect name="templateId" required className={control}>
                {history.templates.map((template) => (
                  <option key={template.id} value={template.id}>
                    {template.name}
                  </option>
                ))}
              </StudioSelect>
            </label>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block text-sm">
                Retail rule
                <StudioSelect className={control} name="field">
                  <option value="receiptCount">Completed receipt count</option>
                  <option value="daysSinceLastReceipt">Days since last receipt</option>
                  <option value="churnScore">
                    Stop-coming score, 0–100, higher means more likely to stop (updated nightly)
                  </option>
                </StudioSelect>
              </label>
              <label className="block text-sm">
                At least
                <Input
                  name="threshold"
                  className="mt-1 min-h-11"
                  type="number"
                  min={0}
                  max={100000}
                  defaultValue={1}
                  required
                />
              </label>
            </div>
            <label className="block text-sm">
              Send date and time ({zoneLabel})
              <Input name="scheduledAt" type="datetime-local" className="mt-1 min-h-11" required />
            </label>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block text-sm">
                Quiet hours start (0–23)
                <Input
                  name="quietStart"
                  className="mt-1 min-h-11"
                  type="number"
                  min={0}
                  max={23}
                  defaultValue={22}
                  required
                />
              </label>
              <label className="block text-sm">
                Quiet hours end (0–23)
                <Input
                  name="quietEnd"
                  className="mt-1 min-h-11"
                  type="number"
                  min={0}
                  max={23}
                  defaultValue={8}
                  required
                />
              </label>
              <label className="block text-sm">
                Maximum captures per customer
                <Input
                  name="cap"
                  className="mt-1 min-h-11"
                  type="number"
                  min={1}
                  max={10}
                  defaultValue={1}
                  required
                />
              </label>
              <label className="block text-sm">
                Rolling window (days)
                <Input
                  name="window"
                  className="mt-1 min-h-11"
                  type="number"
                  min={1}
                  max={90}
                  defaultValue={7}
                  required
                />
              </label>
            </div>
          </MarketingActionForm>
        </SectionCard>
      </div>
    </div>
  );
}
