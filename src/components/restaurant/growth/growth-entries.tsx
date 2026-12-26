'use client';
import { growthTime } from '@/lib/ai/growth-display';
import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { browserUuid } from '@/lib/browser-uuid';
import { SectionCard } from '@/components/ui/section-card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  validGrowthPeriod,
  type GrowthGenerationResult,
} from '@/lib/restaurant/growth-review-contract';
import type { GrowthList } from '@/lib/restaurant/growth-generation';
export function GrowthEntries({
  branchId,
  entries,
  onGenerate,
}: {
  branchId: string;
  entries: GrowthList | null;
  onGenerate: (input: unknown) => Promise<GrowthGenerationResult>;
}) {
  const urdu = entries?.status === 'AVAILABLE' && entries.locale === 'ur';
  const statuses: Record<string, string> = urdu
    ? {
        READY: 'جائزے کے لیے تیار',
        UNAVAILABLE: 'دستیاب نہیں',
        INSUFFICIENT_DATA: 'مزید ریکارڈ درکار ہے',
        INVALID: 'تجویز تیار نہیں ہوئی',
      }
    : {
        READY: 'Ready to review',
        UNAVAILABLE: 'Unavailable',
        INSUFFICIENT_DATA: 'More evidence needed',
        INVALID: 'No suggestion generated',
      };
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const through = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<'INVALID' | 'DENIED' | 'CONFLICT' | 'UNKNOWN' | null>(null);
  const messages = {
    INVALID: urdu
      ? 'آخری دن پہلے دن سے پہلے نہیں ہو سکتا۔ زیادہ سے زیادہ 45 دن منتخب کریں۔'
      : 'Choose an end date on or after the start date, up to 45 days in total.',
    DENIED: urdu
      ? 'آپ کو اس برانچ کے لیے تجویز بنانے کی اجازت نہیں ہے۔'
      : 'You do not have permission to generate an insight for this branch.',
    CONFLICT: urdu
      ? 'یہ درخواست پہلے ہی استعمال ہو چکی ہے۔ محفوظ تجاویز دوبارہ دیکھیں۔'
      : 'This request was already used. Check the saved insights before trying again.',
    UNKNOWN: urdu
      ? 'نتیجہ نامعلوم ہے۔ نئی درخواست سے پہلے اسی درخواست کا نتیجہ دوبارہ دیکھیں۔'
      : 'The result is unknown. Reconcile this same request before generating another.',
  };
  const [pending, setPending] = useState<{
    branchId: string;
    from: string;
    to: string;
    requestId: string;
  } | null>(null);
  return (
    <SectionCard title={urdu ? 'محفوظ تجاویز' : 'Saved insights'} titleLevel={2}>
      <form method="get" className="mb-4 flex flex-wrap items-end gap-3">
        <label>
          {urdu ? 'برانچ کی شناخت' : 'Branch ID'}
          <Input
            className="min-h-11"
            name="branch"
            defaultValue={branchId}
            required
            maxLength={200}
          />
        </label>
        <Button className="min-h-11" type="submit" variant="outline">
          {urdu ? 'برانچ کھولیں' : 'Open branch'}
        </Button>
      </form>
      {entries?.status === 'AVAILABLE' ? (
        <>
          {!entries.items.length && (
            <p>
              {urdu ? 'اس برانچ کی کوئی تجویز محفوظ نہیں۔' : 'No saved insights for this branch.'}
            </p>
          )}
          <ul className="space-y-2">
            {entries.items.map((item) => (
              <li key={item.id}>
                <Link
                  className="underline focus-visible:ring-2 focus-visible:ring-ring"
                  href={`/restaurant/growth?${new URLSearchParams({ branch: branchId, insight: item.id })}`}
                >
                  {growthTime(item.createdAt, entries.timeZone, urdu)} ·{' '}
                  {statuses[item.status] ?? (urdu ? 'نامعلوم' : 'Unknown')}
                </Link>
              </li>
            ))}
          </ul>
          {entries.truncated && (
            <p>
              {urdu
                ? 'تازہ ترین 20 تجاویز دکھائی جا رہی ہیں۔'
                : 'Showing the latest 20 saved insights.'}
            </p>
          )}
          <form
            className="mt-4 space-y-4"
            onSubmit={async (event) => {
              event.preventDefault();
              if (busy) return;
              const fields = new FormData(event.currentTarget);
              const input = pending ?? {
                branchId,
                from: String(fields.get('from')),
                to: String(fields.get('to')),
                requestId: browserUuid(),
              };
              if (!validGrowthPeriod(input)) {
                setError('INVALID');
                through.current?.focus();
                return;
              }
              setPending(input);
              setBusy(true);
              setError(null);
              try {
                const result = await onGenerate(input);
                setPending(null);
                if ('error' in result) {
                  setError(result.error);
                  return;
                }
                router.push(
                  `/restaurant/growth?${new URLSearchParams({ branch: branchId, insight: result.insightId })}`
                );
              } catch {
                setError('UNKNOWN');
              } finally {
                setBusy(false);
              }
            }}
          >
            <p className="text-sm text-text-muted">
              {urdu ? (
                'نئی تجویز کے لیے اصل ریکارڈ دیکھیں۔ ناکافی معلومات کی صورت میں تجویز دستیاب نہیں ہو گی۔'
              ) : (
                <>
                  Check source evidence for a new insight. Unsupported or sparse evidence is saved
                  as unavailable; recommendations require qualifying evidence.
                </>
              )}
            </p>
            <div className="flex flex-wrap gap-3">
              <label>
                {urdu ? 'پہلا دن' : 'From'}
                <Input
                  className="min-h-11"
                  name="from"
                  type="date"
                  onChange={() => setError(null)}
                  required
                  disabled={busy || !!pending}
                />
              </label>
              <label>
                {urdu ? 'آخری دن' : 'Through'}
                <Input
                  className="min-h-11"
                  name="to"
                  ref={through}
                  type="date"
                  aria-invalid={error === 'INVALID'}
                  aria-describedby={error === 'INVALID' ? 'growth-error' : undefined}
                  onChange={() => setError(null)}
                  required
                  disabled={busy || !!pending}
                />
              </label>
            </div>
            <Button className="min-h-11" type="submit" disabled={busy}>
              {busy
                ? urdu
                  ? 'ریکارڈ کی جانچ جاری ہے…'
                  : 'Checking evidence…'
                : pending
                  ? urdu
                    ? 'محفوظ درخواست کا نتیجہ دیکھیں'
                    : 'Reconcile saved request'
                  : urdu
                    ? 'تجویز حاصل کریں'
                    : 'Generate insight'}
            </Button>
            {error && (
              <p id="growth-error" role="alert" className="text-sm text-destructive">
                {messages[error]}
              </p>
            )}
          </form>
        </>
      ) : (
        <p role="status">
          {entries?.status === 'DENIED'
            ? 'You do not have access to this branch.'
            : branchId
              ? 'Saved insights are unavailable.'
              : 'Choose an authorized branch to view saved insights.'}
        </p>
      )}
    </SectionCard>
  );
}
