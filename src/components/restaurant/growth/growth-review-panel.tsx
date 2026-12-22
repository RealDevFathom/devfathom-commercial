'use client';

import { SelectField as StudioSelect } from '@/components/ui/select-field';

import { useState } from 'react';
import { browserUuid } from '@/lib/browser-uuid';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { Button } from '@/components/ui/button';
import { StatusPill } from '@/components/ui/status-pill';
import {
  RESTAURANT_GROWTH_ACTIONS,
  GROWTH_EVIDENCE_LABELS,
  growthEvidenceLink,
  type GrowthView,
  type GrowthReviewInput,
} from '@/lib/restaurant/growth-review-contract';

import { growthValue } from '@/lib/ai/growth-display';

const urduEvidence: Record<keyof typeof GROWTH_EVIDENCE_LABELS, string> = {
  gross_sales_minor: 'کاروباری تاریخ کے حساب سے مفت اشیا اور رعایت سے پہلے مجموعی فروخت',
  settled_sales_minor: 'مفت اشیا، رعایت اور واپسی کے بعد خالص فروخت۔ یہ منافع نہیں',
  refunds_minor: 'واپسی کی تاریخ کے مطابق خالص فروخت سے منہا کی گئی رقم',
  comps_minor: 'کاروباری تاریخ کے حساب سے مفت اشیا',
  discounts_minor: 'کاروباری تاریخ کے حساب سے درج شدہ رعایت',
  loyalty_eligible_count: 'اہل ارکان۔ فہرست بناتے وقت اجازت کی تصدیق کریں',
  catering_confirmed_count: 'تقریب کی تاریخ کے مطابق تصدیق شدہ بکنگ۔ یہ مکمل فروخت نہیں',
  recipe_cost_coverage_count: 'معلوم لاگت والی رسیدیں۔ یہ منافع نہیں',
};
const urduActions: Record<keyof typeof RESTAURANT_GROWTH_ACTIONS, string> = {
  LOYALTY_REVIEW: 'وفاداری پروگرام کی اہلیت دیکھیں',
  CATERING_REVIEW: 'کیٹرنگ کی طلب دیکھیں',
  INVENTORY_COST_REVIEW: 'اسٹاک کی لاگت کے ریکارڈ کا جائزہ لیں',
};
// These are business dates encoded at UTC midnight, independent of the saved-at instant.
function businessDays(range: { from: string; cutoff: string }, urdu: boolean) {
  const start = new Date(range.from);
  const end = new Date(Date.parse(range.cutoff) - 1);
  if (!(start <= end)) return urdu ? 'نامعلوم مدت' : 'Unknown dates';
  return new Intl.DateTimeFormat(urdu ? 'ur-PK' : 'en-GB', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).formatRange(start, end);
}

const messages = {
  DENIED: 'You do not have access to review growth insights for this branch.',
  UNAVAILABLE: 'Recommendations are unavailable. Existing reports remain available.',
  INSUFFICIENT_DATA:
    'There is not enough qualifying evidence for a recommendation. Small or unknown customer cohorts are withheld.',
  INVALID: 'This saved result cannot be reviewed. Open the source reports for verified figures.',
  NOT_FOUND: 'No saved recommendation was found for this branch.',
  STALE: 'The saved evidence has changed. A new generation is required before review.',
};
const urduMessages: typeof messages = {
  DENIED: 'آپ کو اس برانچ کی تجاویز دیکھنے کی اجازت نہیں۔',
  UNAVAILABLE: 'تجاویز دستیاب نہیں۔ موجودہ رپورٹیں دستیاب ہیں۔',
  INSUFFICIENT_DATA:
    'تجویز کے لیے کافی معلومات نہیں۔ چھوٹے یا نامعلوم گروپوں کی معلومات پوشیدہ ہیں۔',
  INVALID: 'اس تجویز کا جائزہ نہیں لیا جا سکتا۔ اصل رپورٹیں دیکھیں۔',
  NOT_FOUND: 'اس برانچ کی کوئی محفوظ تجویز نہیں ملی۔',
  STALE: 'ریکارڈ تبدیل ہو چکا ہے۔ پہلے نئی تجویز حاصل کریں۔',
};
export function GrowthReviewPanel({
  locale = 'en',
  view,
  onReview,
  loading = false,
  children,
}: {
  children?: React.ReactNode;
  locale?: 'ur' | 'en';
  view: GrowthView;
  onReview?: (input: GrowthReviewInput) => Promise<GrowthView>;
  loading?: boolean;
}) {
  const urdu = locale === 'ur';
  const [updated, setUpdated] = useState<GrowthView | null>(null);
  const [priorities, setPriorities] = useState<Record<number, 'NORMAL' | 'HIGH'>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [confirm, setConfirm] = useState<{ index: number; decision: 'APPROVE' | 'REJECT' } | null>(
    null
  );
  // Preserve exact request across unknown failures; never mint a second decision on retry.
  const [pending, setPending] = useState<GrowthReviewInput | null>(null);
  const current = updated ?? view;
  async function submit(index: number, decision: GrowthReviewInput['decision']) {
    if (current.status !== 'READY' || !onReview) return;
    const input = pending ?? {
      branchId: current.branchId,
      insightId: current.insightId,
      recommendation: index,
      expectedHash: current.hash,
      expectedVersion: current.version,
      expectedRevision: current.reviews.find((r) => r.recommendation === index)?.revision ?? 0,
      requestId: browserUuid(),
      decision,
      settings: {
        priority:
          priorities[index] ??
          current.reviews.find((r) => r.recommendation === index)?.settings.priority ??
          'NORMAL',
        objective:
          RESTAURANT_GROWTH_ACTIONS[current.projection.recommendations[index].action].objective,
      },
    };
    setPending(input);
    setBusy(true);
    setError(false);
    try {
      setUpdated(await onReview(input));
      setPending(null);
      setConfirm(null);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-6" lang={locale} dir={urdu ? 'rtl' : 'ltr'}>
      <PageHeader
        eyebrow={urdu ? 'ریستوران' : 'Restaurant'}
        heading={urdu ? 'ترقی کا جائزہ' : 'Growth review'}
        description={
          urdu
            ? 'اندرونی مسودہ تیار کرنے سے پہلے اصل ریکارڈ کے ساتھ تجاویز کا جائزہ لیں۔'
            : 'Review saved recommendations against their evidence before creating an internal draft.'
        }
      />
      {children}
      <SectionCard title={urdu ? 'تجاویز کا جائزہ' : 'Recommendation review'} titleLevel={2}>
        <p className="mb-4 text-sm text-text-muted">
          {urdu ? (
            'اضافی فروخت یا منافع ثابت نہیں۔ پیغامات کی لاگت معلوم نہیں۔ منظوری سے صرف اندرونی مسودہ بنے گا۔ شائع کرنے یا بھیجنے کے لیے الگ عمل درکار ہے۔'
          ) : (
            <>
              Observational evidence does not establish causal lift or ROI. Message cost is unknown.
              Approval creates an internal draft; publishing and delivery require separate
              workflows.
            </>
          )}
        </p>
        {loading ? (
          <p role="status">
            {urdu ? 'محفوظ تجاویز لوڈ ہو رہی ہیں…' : 'Loading saved recommendations…'}
          </p>
        ) : current.status !== 'READY' ? (
          <p role="status">{(urdu ? urduMessages : messages)[current.status]}</p>
        ) : (
          <>
            {current.diagnostic && (
              <p className="mb-4 text-sm text-text-muted" role="note">
                {urdu
                  ? 'یہ آزمائشی نتیجہ ہے۔ اصل سروس کی تصدیق نہیں ہوئی۔'
                  : 'Synthetic diagnostic: deterministic model double. Configured provider not verified.'}
              </p>
            )}
            <p className="mb-4 break-words text-sm text-text-muted">
              {urdu ? 'منتخب کاروباری دن' : 'Business days'}{' '}
              {businessDays(current.projection.current, urdu)} · {urdu ? 'موازنہ' : 'Comparison'}{' '}
              {businessDays(current.projection.comparison, urdu)}
            </p>
            {current.projection.recommendations.map((rec, index) => {
              const action = RESTAURANT_GROWTH_ACTIONS[rec.action];
              const saved = current.reviews.find((r) => r.recommendation === index);
              const final = saved?.decision === 'APPROVE' || saved?.decision === 'REJECT';
              return (
                <section key={index} className="space-y-3 border-t border-border-subtle py-5">
                  <h3 className="font-semibold">{urdu ? urduActions[rec.action] : action.label}</h3>
                  <StatusPill
                    status={saved?.decision ?? 'Awaiting review'}
                    label={
                      urdu
                        ? saved
                          ? { APPROVE: 'منظور', EDIT: 'ترمیم شدہ', REJECT: 'مسترد' }[saved.decision]
                          : 'جائزے کا انتظار'
                        : undefined
                    }
                  />
                  <ul className="space-y-2 text-sm">
                    {rec.evidence.map((fact, i) => (
                      <li key={i}>
                        {(urdu ? urduEvidence : GROWTH_EVIDENCE_LABELS)[fact.key]}{' '}
                        <bdi dir="ltr" className="font-mono tabular-nums">
                          {growthValue(
                            fact.value,
                            fact.unit === 'INTEGER_MINOR' ? current.projection.currency : undefined
                          )}
                        </bdi>{' '}
                        ·{' '}
                        {
                          (urdu
                            ? {
                                COMPLETE: 'مکمل ریکارڈ',
                                PARTIAL: 'نامکمل ریکارڈ',
                                ESTIMATED: 'تخمینہ',
                              }
                            : {
                                COMPLETE: 'Complete data',
                                PARTIAL: 'Incomplete data',
                                ESTIMATED: 'Estimate',
                              })[fact.coverage]
                        }{' '}
                        ·{' '}
                        {fact.period === 'CURRENT'
                          ? urdu
                            ? 'منتخب مدت'
                            : 'Selected period'
                          : urdu
                            ? 'پچھلی مدت'
                            : 'Previous period'}
                      </li>
                    ))}
                  </ul>
                  <a
                    className="underline focus-visible:ring-2 focus-visible:ring-ring"
                    href={action.path}
                  >
                    {urdu ? 'متعلقہ شعبہ کھولیں' : 'Open source workspace'}
                  </a>
                  {rec.evidence.some((fact) => fact.unit === 'INTEGER_MINOR') &&
                    (['current', 'comparison'] as const).map((period) => (
                      <a
                        key={period}
                        className="ml-3 underline focus-visible:ring-2 focus-visible:ring-ring"
                        href={growthEvidenceLink(current.branchId, current.projection[period])}
                      >
                        {urdu ? (
                          period === 'current' ? (
                            'منتخب مدت کا مالی ریکارڈ'
                          ) : (
                            'پچھلی مدت کا مالی ریکارڈ'
                          )
                        ) : (
                          <>Open {period} financial evidence</>
                        )}
                      </a>
                    ))}
                  <p className="text-sm text-text-muted">
                    {urdu
                      ? 'وصول کنندگان کے انتخاب، قیمتوں، بجٹ اور اوقات میں تبدیلی دستیاب نہیں۔'
                      : 'Recipient selection, prices, budgets and schedules are unavailable.'}
                  </p>
                  {saved?.draftId && (
                    <p role="status">
                      {urdu
                        ? 'اندرونی مسودہ بن گیا۔ کچھ شائع یا ارسال نہیں ہوا۔'
                        : 'Internal draft created. Nothing published or sent.'}
                    </p>
                  )}
                  <label className="block text-sm">
                    {urdu ? 'جائزے کی ترجیح' : 'Review priority'}
                    <StudioSelect
                      className="ml-3 min-h-11 rounded-sm border border-border-default bg-surface-page px-3 focus-visible:ring-2 focus-visible:ring-ring"
                      value={priorities[index] ?? saved?.settings.priority ?? 'NORMAL'}
                      disabled={busy || final || !!pending || !onReview}
                      onChange={(event) =>
                        setPriorities({
                          ...priorities,
                          [index]: event.target.value as 'NORMAL' | 'HIGH',
                        })
                      }
                    >
                      <option value="NORMAL">{urdu ? 'عام' : 'Normal'}</option>
                      <option value="HIGH">{urdu ? 'زیادہ' : 'High'}</option>
                    </StudioSelect>
                  </label>
                  <div className="flex flex-wrap gap-3">
                    <Button
                      variant="outline"
                      disabled={busy || final || !onReview || !!pending}
                      onClick={() => void submit(index, 'EDIT')}
                    >
                      {urdu ? 'ترتیبات محفوظ کریں' : 'Save reviewed settings'}
                    </Button>
                    <Button
                      variant="destructive"
                      disabled={busy || final || !onReview || !!pending}
                      onClick={() => setConfirm({ index, decision: 'REJECT' })}
                    >
                      {urdu ? 'مسترد کریں' : 'Reject'}
                    </Button>
                    <Button
                      disabled={busy || final || !onReview || !!pending}
                      onClick={() => setConfirm({ index, decision: 'APPROVE' })}
                    >
                      {urdu ? 'مسودے کے لیے منظوری دیں' : 'Approve to draft'}
                    </Button>
                  </div>
                  {confirm?.index === index && (
                    <div
                      className="space-y-3"
                      role="group"
                      aria-label={urdu ? 'فیصلے کی تصدیق کریں' : 'Confirm decision'}
                    >
                      <p>
                        {confirm.decision === 'APPROVE'
                          ? urdu
                            ? 'یہ اندرونی مسودہ بنائیں؟'
                            : 'Create this internal draft?'
                          : urdu
                            ? 'یہ تجویز مسترد کریں؟'
                            : 'Reject this recommendation?'}{' '}
                        {urdu ? 'یہ حتمی فیصلہ ہے۔' : 'This decision is final.'}
                      </p>
                      <Button
                        disabled={busy || !!pending}
                        onClick={() => void submit(index, confirm.decision)}
                      >
                        {urdu ? (
                          confirm.decision === 'APPROVE' ? (
                            'منظوری کی تصدیق کریں'
                          ) : (
                            'مسترد کرنے کی تصدیق کریں'
                          )
                        ) : (
                          <>Confirm {confirm.decision.toLowerCase()}</>
                        )}
                      </Button>{' '}
                      <Button
                        variant="outline"
                        disabled={busy || !!pending}
                        onClick={() => setConfirm(null)}
                      >
                        {urdu ? 'منسوخ کریں' : 'Cancel'}
                      </Button>
                    </div>
                  )}
                </section>
              );
            })}
          </>
        )}
        {error && (
          <p role="alert">
            {urdu
              ? 'نتیجہ نامعلوم ہے۔ اسی درخواست کا نتیجہ دوبارہ دیکھیں۔'
              : 'Review outcome is unknown. Retry the same request to reconcile.'}
          </p>
        )}
        {error && pending && (
          <Button
            disabled={busy}
            onClick={() => void submit(pending.recommendation, pending.decision)}
          >
            {urdu ? 'جائزے کا نتیجہ دیکھیں' : 'Reconcile review'}
          </Button>
        )}
        {busy && <p role="status">{urdu ? 'جائزہ محفوظ ہو رہا ہے…' : 'Saving review…'}</p>}
      </SectionCard>
    </div>
  );
}
