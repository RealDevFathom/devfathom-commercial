import type { AskFathomUnavailableReason } from '@/lib/ai/ask-fathom-settings';
import type { AssistantReplyLocale } from '@/lib/ai/reply-locale';
import { urduMetrics } from '@/lib/ai/growth-urdu';
import { SelectField as StudioSelect } from '@/components/ui/select-field';
import Link from 'next/link';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { Input } from '@/components/ui/input';
import { GROWTH_METRICS, presentGrowthRecommendation } from '@/lib/ai/growth-recommendations';
import type { listGrowthInsights } from '@/lib/pharmacy/growth-insights';
import {
  localCalendarDays,
  localInputValue,
  recentCompletedDays,
  timeZoneLabel,
} from '@/lib/pharmacy/marketing-dates';
import { growthValue, growthTime } from '@/lib/ai/growth-display';
import { workspaceTimezone } from '@/lib/timezone';
import { pharmacyCalendarDay } from '@/lib/pharmacy/business-day';
import { MarketingActionForm } from './action-form';

type History = Awaited<ReturnType<typeof listGrowthInsights>>;
const REVIEW_WORKSPACES: Partial<
  Record<
    ReturnType<typeof presentGrowthRecommendation>['kind'],
    { label: string; href: (branchId: string) => string }
  >
> = {
  LOYALTY_REVIEW: {
    label: 'Open loyalty review',
    href: (branchId) => `/pharmacy/loyalty?branchId=${encodeURIComponent(branchId)}`,
  },
  INVENTORY_COST_REVIEW: {
    label: 'Open inventory review',
    href: (branchId) => `/pharmacy/inventory?branch=${encodeURIComponent(branchId)}`,
  },
};
/** Owner-facing names for saved evidence; definitions stay server-owned in GROWTH_METRICS. */
const METRIC_LABELS: Record<keyof typeof GROWTH_METRICS, string> = {
  settled_sales_minor: 'Sales after refunds',
  posted_margin_minor: 'Profit margin',
  receipt_count: 'Receipts for known customers',
  consent_eligible_retail_count: 'Customers who agreed to messages',
  repeat_visit_count: 'Repeat visits',
  meta_delivered_count: 'Messages delivered',
  meta_attributed_sales_minor: 'Sales linked to messages',
  refunds_minor: 'Refunds',
  comps_minor: 'Free items given',
  discounts_minor: 'Discounts',
  daypart_sales_minor: 'Sales by time of day',
  family_sales_minor: 'Sales by menu group',
  recipe_cost_coverage_count: 'Receipts with known recipe cost',
  wastage_minor: 'Stock written off',
  inventory_value_minor: 'Stock value',
  loyalty_eligible_count: 'Loyalty members who can be contacted',
  catering_quote_count: 'Catering quotes',
  catering_confirmed_count: 'Confirmed catering bookings',
  catering_fulfilled_count: 'Completed catering bookings',
  catering_headcount: 'Catering guests',
  catering_capacity_count: 'Catering capacity',
  catering_estimated_margin_minor: 'Estimated catering margin',
};
const PERIOD_LABELS = { CURRENT: 'chosen days', COMPARISON: 'days before' } as const;
const COVERAGE_LABELS = {
  COMPLETE: 'complete data',
  PARTIAL: 'incomplete data',
  ESTIMATED: 'estimated',
} as const;
/** Failures that a later run can clear once AI is set up or the service recovers. */
const RETRYABLE_FAILURES = new Set(['CONFIGURATION', 'PROVIDER', 'TIMEOUT']);
type SavedInsight = NonNullable<History>['insights'][number];
type SavedFact = SavedInsight['snapshot']['facts'][number];

function factValue(fact: SavedFact, currency: string) {
  return growthValue(fact.value, fact.metric.endsWith('_minor') ? currency : undefined);
}

/** Legacy UTC windows may cover only part of each local day. Retrying by date would widen them. */
function localDays(period: { from: string; cutoff: string }, zone: string, urdu: boolean) {
  const first = new Date(period.from);
  const cutoff = new Date(period.cutoff);
  if (!(first < cutoff)) return null;
  const days = localCalendarDays(first, cutoff, zone);
  if (days === null) {
    const label = urdu
      ? growthTime(first, zone, true) + ' سے ' + growthTime(cutoff, zone, true) + ' سے پہلے تک'
      : growthTime(first, zone, false) + ' until just before ' + growthTime(cutoff, zone, false);
    return { label, retry: false as const };
  }
  const last = new Date(cutoff.getTime() - 1);
  const label = new Intl.DateTimeFormat(urdu ? 'ur-PK' : 'en-GB', {
    timeZone: zone,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).formatRange(first, last);
  return {
    firstDay: pharmacyCalendarDay(zone, first),
    lastDay: pharmacyCalendarDay(zone, last),
    label,
    retry: days >= 1 && days <= 90,
  };
}

function FactLine({
  fact,
  urdu,
  currency,
  zone,
  definition,
  showGroup,
}: {
  fact: SavedFact;
  urdu: boolean;
  currency: string;
  zone: string;
  definition?: string;
  showGroup?: boolean;
}) {
  if (urdu)
    return (
      <li className="break-words">
        <strong>
          {urduMetrics[fact.metric][0]} <bdi dir="ltr">{factValue(fact, currency)}</bdi>
        </strong>
        {' · '}
        {fact.period === 'CURRENT' ? 'منتخب مدت' : 'پچھلی مدت'}
        {' · '}
        {{ COMPLETE: 'مکمل ریکارڈ', PARTIAL: 'نامکمل ریکارڈ', ESTIMATED: 'تخمینہ' }[fact.coverage]}
        {showGroup && ' · گروپ میں افراد ' + fact.cohortSize} · تازہ کاری{' '}
        {growthTime(fact.freshAt, zone, true)}
        <span className="block text-text-muted">{urduMetrics[fact.metric][1]}</span>
      </li>
    );
  return (
    <li className="break-words">
      <strong>
        {METRIC_LABELS[fact.metric] ?? fact.metric}: {factValue(fact, currency)}
      </strong>{' '}
      · {PERIOD_LABELS[fact.period]} · {COVERAGE_LABELS[fact.coverage]}
      {showGroup ? ` · group size: ${fact.cohortSize}` : ''} · updated{' '}
      {growthTime(fact.freshAt, zone, false)}
      {definition && <span className="block text-text-muted">{definition}</span>}
    </li>
  );
}

const control =
  'mt-1 min-h-11 w-full rounded-md border border-input bg-surface-raised px-3 text-sm focus-visible:outline-2 focus-visible:outline-ring';
export function GrowthPanel({
  branchId,
  history,
  templates,
  unavailable = false,
  locale = 'en',
  readiness,
  timeZone,
}: {
  branchId: string;
  history: History | null;
  templates: Array<{ id: string; name: string }>;
  unavailable?: boolean;
  locale?: AssistantReplyLocale;
  readiness?: AskFathomUnavailableReason | 'UNKNOWN' | null;
  /** Workspace zone: periods and schedules are entered as local days and times. */
  timeZone?: string;
}) {
  const urdu = locale === 'ur';
  const zone = workspaceTimezone(timeZone);
  const zoneLabel = urdu && zone === 'Asia/Karachi' ? 'پاکستانی وقت (PKT)' : timeZoneLabel(zone);
  const recent = recentCompletedDays(zone, 30);
  // The page skips the settings check when the scoped history read fails.
  const canGenerate = !unavailable && history !== null && readiness == null;
  return (
    <SectionCard
      lang={locale}
      dir={urdu ? 'rtl' : 'ltr'}
      title={urdu ? 'کاروباری ترقی کے لیے تجاویز' : 'AI growth insights'}
      titleLevel={2}
    >
      <div className="space-y-6">
        <p className="text-sm text-text-body">
          {urdu ? (
            'رسیدوں، اجازت دینے والے گاہکوں، مالی ریکارڈ اور اسٹاک کے تخمینوں کی بنیاد پر تجاویز دیکھیں۔ چھوٹے گروپوں کی معلومات پوشیدہ ہیں۔'
          ) : (
            <>
              Suggestions use receipt totals, loyalty members who agreed to messages, posted amounts
              and estimated stock values. We hide small groups for privacy.
            </>
          )}
        </p>
        {unavailable || !history ? (
          <p role="alert" className="text-sm text-text-body">
            {urdu ? (
              'پچھلی تجاویز دستیاب نہیں۔ آپ نیچے مسودہ بنا سکتے ہیں۔'
            ) : (
              <>
                Insight history is unavailable. Manual campaign drafting remains available below.
                Reload before retrying a review.
              </>
            )}
          </p>
        ) : (
          <p id="growth-ai-setup" className="text-sm text-text-body">
            {readiness === 'AI_NOT_CONFIGURED' ? (
              urdu ? (
                'اے آئی سروس کی ترتیب نامکمل ہے۔ ڈیوفیتھم سے رابطہ کریں۔ ترتیب مکمل ہونے پر صفحہ دوبارہ کھولیں۔'
              ) : (
                'The AI service needs to be configured. Contact DevFathom support to finish setup, then reload this page.'
              )
            ) : readiness === 'DEMO_WORKSPACE' ? (
              urdu ? (
                'ڈیمو میں تجاویز دستیاب نہیں۔'
              ) : (
                'AI suggestions are unavailable in demo workspaces.'
              )
            ) : readiness === 'AI_UNAVAILABLE' ? (
              urdu ? (
                'اے آئی سروس فی الحال دستیاب نہیں۔ بعد میں دوبارہ کوشش کریں۔'
              ) : (
                'The AI service is currently unavailable. Check again later.'
              )
            ) : readiness === 'UNKNOWN' ? (
              urdu ? (
                'سروس کی دستیابی کی تصدیق نہیں ہو سکی۔ دوبارہ جانچ کے لیے صفحہ دوبارہ کھولیں۔'
              ) : (
                'We could not check the current AI settings. Reload this page to check again.'
              )
            ) : readiness === null ? (
              urdu ? (
                'موجودہ ترتیبات کے تحت آپ نئی تجاویز کی درخواست کر سکتے ہیں۔'
              ) : (
                'Current settings allow you to request new suggestions.'
              )
            ) : (
              <>
                {urdu
                  ? 'تجاویز کے لیے آسک فیتھم فعال کریں۔ '
                  : 'AI insights need Ask Fathom turned on for your company. '}
                <Link
                  className="underline focus-visible:outline-2 focus-visible:outline-ring"
                  href="/organization"
                >
                  {urdu ? 'تنظیم کی ترتیبات کھولیں' : 'Turn on AI in Organization settings'}
                </Link>
                {urdu
                  ? '۔ ضرورت پڑنے پر مدد کے لیے رابطہ کریں۔'
                  : '. If setup is incomplete, contact DevFathom support.'}
              </>
            )}{' '}
            {urdu
              ? 'آپ نیچے خود بھی مسودہ بنا سکتے ہیں۔'
              : 'Manual campaigns below work without AI.'}
          </p>
        )}
        {canGenerate && (
          <MarketingActionForm
            branchId={branchId}
            operation="growth-generate"
            label={urdu ? 'تجاویز حاصل کریں' : 'Generate insights'}
            timeZone={zone}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="text-sm">
                {urdu ? 'پہلا دن' : 'First day'}
                <Input
                  name="from"
                  type="date"
                  required
                  defaultValue={recent.firstDay}
                  max={recent.lastDay}
                  aria-describedby="growth-period-help"
                  className="mt-1 min-h-11"
                />
              </label>
              <label className="text-sm">
                {urdu ? 'آخری دن' : 'Last day'}
                <Input
                  name="lastDay"
                  type="date"
                  required
                  defaultValue={recent.lastDay}
                  max={recent.lastDay}
                  aria-describedby="growth-period-help"
                  className="mt-1 min-h-11"
                />
              </label>
            </div>
            <p id="growth-period-help" className="text-sm text-text-muted">
              {urdu ? (
                <>
                  پچھلے 30 مکمل دن دکھائے گئے ہیں۔ کل تک کے 1 سے 90 مکمل دن منتخب کریں۔ اسی دورانیے
                  کی پچھلی مدت سے موازنہ ہو گا۔ ({zoneLabel})
                </>
              ) : (
                <>
                  Pre-filled with the last 30 full days. Choose 1 to 90 full days ending yesterday
                  or earlier, in {zoneLabel}. Results are compared with the same number of days just
                  before.
                </>
              )}
            </p>
          </MarketingActionForm>
        )}
        {canGenerate && history && !history.insights.length && (
          <p className="text-sm text-text-body">
            {urdu
              ? 'کوئی تجویز محفوظ نہیں۔ مکمل مدت کا انتخاب کریں۔'
              : 'No saved insights. Generate a completed period to inspect available evidence.'}
          </p>
        )}
        {history?.insights.map((insight) => (
          <article key={insight.id} className="space-y-4 border-t border-border-subtle pt-4">
            <StatusPill
              status={insight.status}
              label={
                {
                  READY: urdu ? 'جائزے کے لیے تیار' : 'Ready to review',
                  UNAVAILABLE: urdu ? 'تجاویز دستیاب نہیں' : 'Suggestions unavailable',
                  INVALID: urdu ? 'کوئی تجویز نہیں بن سکی' : 'No suggestion generated',
                  INSUFFICIENT_DATA: urdu ? 'مزید معلومات درکار ہیں' : 'More evidence needed',
                }[insight.status]
              }
            />
            <p className="break-words text-sm text-text-muted">
              {localDays(insight.snapshot.current, zone, urdu)?.label ??
                (urdu ? 'مدت معلوم نہیں' : 'Unknown days')}
              , {zoneLabel}. {urdu ? 'محفوظ کیا گیا' : 'Saved'}{' '}
              {growthTime(insight.createdAt, zone, urdu)}.
            </p>
            <section
              className="space-y-3"
              aria-label={urdu ? 'محفوظ مجموعی ریکارڈ' : 'Saved aggregate evidence'}
            >
              <h3 className="font-medium">{urdu ? 'محفوظ ریکارڈ' : 'Saved evidence'}</h3>
              <p className="break-words text-sm text-text-muted">
                {urdu ? 'موازنہ' : 'Comparison:'}{' '}
                {localDays(insight.snapshot.comparison, zone, urdu)?.label ??
                  (urdu ? 'مدت معلوم نہیں' : 'unknown days')}
                {urdu ? '۔ ' : '. '}
                {urdu ? (
                  <>
                    رقوم {insight.snapshot.currency} میں ہیں۔ پوشیدہ یا غائب اعداد نامعلوم ہیں، صفر
                    نہیں۔
                  </>
                ) : (
                  <>
                    Amounts in {insight.snapshot.currency}. Figures that are missing or hidden for
                    privacy are unknown, not zero.
                  </>
                )}
              </p>
              {!insight.snapshot.facts.length ? (
                <p className="text-sm">
                  {urdu ? (
                    'دکھانے کے لیے کافی معلومات نہیں۔ آپ نیچے خود مسودہ بنا سکتے ہیں۔'
                  ) : (
                    <>
                      No publishable facts for these days. We hide small groups for privacy. You can
                      still draft a campaign manually below.
                    </>
                  )}
                </p>
              ) : (
                <ul className="space-y-3 text-sm">
                  {insight.snapshot.facts.map((fact) => (
                    <FactLine
                      urdu={urdu}
                      key={fact.ref}
                      fact={fact}
                      currency={insight.snapshot.currency}
                      zone={zone}
                      definition={GROWTH_METRICS[fact.metric]}
                      showGroup
                    />
                  ))}
                </ul>
              )}
              <p className="text-sm text-text-muted">
                {urdu ? (
                  'یہ صرف مشاہدہ ہے۔ پیغامات کی لاگت اور اضافی فروخت معلوم نہیں۔ آزمائشی پیغامات حقیقی ترسیل یا فروخت کا ثبوت نہیں۔'
                ) : (
                  <>
                    These figures cannot tell you what messages cost or whether they caused more
                    sales. Test messages do not count as deliveries or sales.
                  </>
                )}
              </p>
            </section>
            {insight.status !== 'READY' && (
              <p className="text-sm text-text-body">
                {insight.status === 'INSUFFICIENT_DATA'
                  ? urdu
                    ? 'رازداری کے لیے چھوٹے گروپ نکالنے کے بعد معلومات ناکافی ہیں۔'
                    : 'After hiding small groups, we had too little information to suggest a campaign.'
                  : insight.failureCode === 'CONFIGURATION'
                    ? urdu
                      ? 'یہ نتیجہ محفوظ کرتے وقت سروس کی ترتیب مکمل نہیں تھی۔'
                      : 'AI was not configured when this result was saved.'
                    : insight.failureCode === 'PROVIDER' || insight.failureCode === 'TIMEOUT'
                      ? urdu
                        ? 'اس وقت سروس دستیاب نہیں تھی۔'
                        : 'AI suggestions were unavailable when this result was saved. Manual drafts remain available.'
                      : urdu
                        ? 'اس ریکارڈ سے کوئی تجویز نہیں بن سکی۔'
                        : 'No suggestion could be generated from this evidence. Manual drafts remain available.'}
              </p>
            )}
            {canGenerate &&
              insight.status === 'UNAVAILABLE' &&
              RETRYABLE_FAILURES.has(insight.failureCode ?? '') &&
              (() => {
                const days = localDays(insight.snapshot.current, zone, urdu);
                if (!days?.retry)
                  return (
                    <p className="text-sm text-text-muted">
                      {urdu
                        ? 'نئی درخواست کے لیے اوپر مکمل مقامی دن منتخب کریں۔'
                        : 'Choose full local days above for a new request. The saved period cannot be repeated exactly with these date fields.'}
                    </p>
                  );
                return (
                  <MarketingActionForm
                    branchId={branchId}
                    operation="growth-generate"
                    label={
                      urdu ? 'انہی دنوں کے لیے دوبارہ درخواست دیں' : 'Generate again for these days'
                    }
                    timeZone={zone}
                  >
                    <input type="hidden" name="from" value={days.firstDay} />
                    <input type="hidden" name="lastDay" value={days.lastDay} />
                    <p className="text-sm text-text-body">
                      {urdu ? (
                        <>یہ محفوظ نتیجہ ہے۔ {days.label} کے لیے نئے ریکارڈ سے تجاویز حاصل کریں۔</>
                      ) : (
                        <>
                          This is a saved result. If AI has been set up or is working again,
                          generate fresh suggestions for {days.label}. Evidence is rebuilt from
                          current records.
                        </>
                      )}
                    </p>
                  </MarketingActionForm>
                );
              })()}
            {insight.status === 'READY' &&
              insight.output?.recommendations.map((rec, index) => {
                const card = presentGrowthRecommendation(insight.snapshot, rec, locale);
                const workspace = REVIEW_WORKSPACES[card.kind];
                const records = history.reviews.filter(
                  (r) => r.insightId === insight.id && r.recommendation === index
                );
                const final = records.find((r) => r.decision !== 'EDIT');
                const edit = records.find((r) => r.decision === 'EDIT')?.settings;
                return (
                  <section key={index} className="space-y-3">
                    <h3 className="font-medium">
                      {index + 1}. {card.hypothesis}
                    </h3>
                    <p className="text-sm">{card.action}</p>
                    <ul className="space-y-2 text-sm">
                      {card.facts.map((f) => (
                        <FactLine
                          urdu={urdu}
                          key={f.ref}
                          fact={f}
                          currency={insight.snapshot.currency}
                          zone={zone}
                          definition={f.definition}
                        />
                      ))}
                    </ul>
                    <ul className="space-y-1 text-sm text-text-muted">
                      {card.limitations.map((l) => (
                        <li key={l}>{l}</li>
                      ))}
                    </ul>
                    {workspace && (
                      <p className="text-sm">
                        <Link
                          className="underline focus-visible:outline-2 focus-visible:outline-ring"
                          href={workspace.href(branchId)}
                        >
                          {urdu
                            ? card.kind === 'LOYALTY_REVIEW'
                              ? 'وفاداری کا جائزہ کھولیں'
                              : 'اسٹاک کا جائزہ کھولیں'
                            : workspace.label}
                        </Link>{' '}
                        {urdu ? (
                          'صرف جائزہ لیں۔ مہم، وصول کنندگان، پوائنٹس، اسٹاک یا قیمتیں تبدیل نہیں ہوں گی۔'
                        ) : (
                          <>
                            Review-only: no campaign, recipients, points, stock or price changes are
                            created from this insight.
                          </>
                        )}
                      </p>
                    )}
                    {final ? (
                      <p className="text-sm">
                        {final.decision === 'REJECT' ? (
                          urdu ? (
                            'تجویز مسترد ہوئی۔ مہم نہیں بنائی گئی۔'
                          ) : (
                            'Rejected. No campaign created.'
                          )
                        ) : (
                          <>
                            {urdu ? 'مسودہ تیار ہو گیا۔' : 'Draft created.'}{' '}
                            <Link
                              className="underline focus-visible:outline-2 focus-visible:outline-ring"
                              href={`/pharmacy/marketing?branch=${encodeURIComponent(branchId)}&campaign=${encodeURIComponent(final.campaignId!)}`}
                            >
                              {urdu ? 'مہم کا جائزہ کھولیں' : 'Open campaign review'}
                            </Link>
                          </>
                        )}
                      </p>
                    ) : card.kind !== 'RETAIL_REVIEW' ? (
                      <MarketingActionForm
                        branchId={branchId}
                        operation="growth-review"
                        label={urdu ? 'تجویز مسترد کریں' : 'Reject insight'}
                      >
                        <input type="hidden" name="insightId" value={insight.id} />
                        <input type="hidden" name="recommendation" value={index} />
                        <input type="hidden" name="decision" value="REJECT" />
                        <label className="flex items-start gap-2 text-sm">
                          <input name="reviewed" type="checkbox" required className="mt-1 size-5" />
                          {urdu
                            ? 'میں نے ریکارڈ اور حدود کا جائزہ لیا ہے۔'
                            : 'I reviewed the evidence and limitations.'}
                        </label>
                      </MarketingActionForm>
                    ) : (
                      <div className="space-y-4">
                        <MarketingActionForm
                          branchId={branchId}
                          operation="growth-review"
                          label={urdu ? 'فیصلہ محفوظ کریں' : 'Save review decision'}
                          timeZone={zone}
                        >
                          <input type="hidden" name="insightId" value={insight.id} />
                          <input type="hidden" name="recommendation" value={index} />
                          <label className="block text-sm">
                            {urdu ? 'فیصلہ' : 'Decision'}
                            <StudioSelect name="decision" className={control} defaultValue="EDIT">
                              <option value="EDIT">
                                {urdu
                                  ? 'جائزے کے لیے تبدیلیاں محفوظ کریں'
                                  : 'Save edits for review'}
                              </option>
                              <option value="APPROVE" disabled={!templates.length}>
                                {urdu
                                  ? 'تجویز منظور کریں اور مسودہ بنائیں'
                                  : 'Approve insight and create draft'}
                              </option>
                              <option value="REJECT">
                                {urdu ? 'تجویز مسترد کریں' : 'Reject insight'}
                              </option>
                            </StudioSelect>
                          </label>
                          <div className="grid gap-4 sm:grid-cols-2">
                            <label className="text-sm">
                              {urdu ? 'مسودے کا نام' : 'Draft name'}
                              <Input
                                name="name"
                                defaultValue={
                                  edit?.name ?? (urdu ? 'مہم کا جائزہ' : 'Retail outreach review')
                                }
                                maxLength={100}
                                className="mt-1 min-h-11"
                              />
                            </label>
                            <label className="text-sm">
                              {urdu ? 'جائزہ شدہ سانچہ' : 'Reviewed template'}
                              <StudioSelect
                                name="templateId"
                                defaultValue={edit?.templateId ?? templates[0]?.id ?? ''}
                                className={control}
                              >
                                <option value="">
                                  {urdu ? 'جائزہ شدہ سانچہ چنیں' : 'Select a reviewed template'}
                                </option>
                                {templates.map((t) => (
                                  <option value={t.id} key={t.id}>
                                    {t.name}
                                  </option>
                                ))}
                              </StudioSelect>
                            </label>
                            <label className="text-sm">
                              {urdu ? 'بھیجنے کی تاریخ اور وقت' : 'Send date and time'} ({zoneLabel}
                              )
                              <Input
                                name="scheduledAt"
                                type="datetime-local"
                                defaultValue={localInputValue(edit?.scheduledAt, zone)}
                                className="mt-1 min-h-11"
                              />
                            </label>
                          </div>
                          <p className="text-sm text-text-muted">
                            {urdu ? (
                              'کم از کم ایک مکمل رسید درکار ہے۔ ہفتے میں ایک پیغام کی حد ہے۔ رات دس سے صبح آٹھ بجے تک پیغام نہیں بھیجا جائے گا۔ فہرست بناتے اور بھیجتے وقت اجازت، STOP اور اہلیت کی دوبارہ تصدیق ہو گی۔ یہ فیصلہ پیغام بھیجنے کی اجازت نہیں دیتا۔'
                            ) : (
                              <>
                                Draft uses completed receipt count ≥ 1, a weekly cap of one, and
                                quiet hours 22:00–08:00. Current consent, STOP and eligibility are
                                rechecked during capture and dispatch. This decision never approves
                                sending.
                              </>
                            )}
                          </p>
                          {!templates.length && (
                            <p className="text-sm">
                              {urdu
                                ? 'مسودہ بنانے سے پہلے نیچے ایک عام سانچہ منظور کریں۔'
                                : 'Approve a generic template below before creating a draft.'}
                            </p>
                          )}
                          <label className="flex items-start gap-2 text-sm">
                            <input
                              name="reviewed"
                              type="checkbox"
                              required
                              className="mt-1 size-5"
                            />
                            {urdu
                              ? 'میں نے ریکارڈ، حدود اور مسودے کی ترتیبات کا جائزہ لیا ہے۔'
                              : 'I reviewed the evidence, limitations and draft settings.'}
                          </label>
                        </MarketingActionForm>
                      </div>
                    )}
                  </section>
                );
              })}
          </article>
        ))}
      </div>
    </SectionCard>
  );
}
