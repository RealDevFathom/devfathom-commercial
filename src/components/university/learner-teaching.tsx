import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import type { LearnerTeachingRows } from '@/lib/university/teaching';

const attendance: Record<string, [string, string]> = {
  PRESENT: ['Present', 'حاضر'],
  ABSENT: ['Absent', 'غیر حاضر'],
  LATE: ['Late', 'تاخیر سے حاضر'],
  EXCUSED: ['Excused', 'رخصت'],
};

export function LearnerTeaching({ teaching, ur }: { teaching?: LearnerTeachingRows; ur: boolean }) {
  const t = (en: string, urdu: string) => (ur ? urdu : en);
  if (!teaching?.length) return null;
  return (
    <SectionCard
      title={t('Class attendance and assessment marks', 'کلاس کی حاضری اور امتحانی نمبر')}
    >
      {teaching.map((row) => {
        const counted = row.meetings?.filter((m) => m.status !== 'EXCUSED') ?? [];
        const attended = counted.filter(
          (m) => m.status === 'PRESENT' || m.status === 'LATE'
        ).length;
        return (
          <details key={row.id} className="border-b border-border-subtle py-2 last:border-b-0">
            <summary className="cursor-pointer py-3 font-semibold text-text-strong focus-visible:ring-2 focus-visible:ring-ring">
              {row.course} · {row.section} · {row.term}
              <span className="mx-2 text-sm font-normal text-text-muted">
                {counted.length
                  ? t(
                      `${attended} of ${counted.length} classes attended`,
                      `${counted.length} میں سے ${attended} کلاسوں میں حاضری`
                    )
                  : t('No counted classes yet', 'ابھی کوئی کلاس درج نہیں ہوئی')}
              </span>
            </summary>
            <p className="pb-2 text-sm text-text-muted">
              {t(
                'Late arrivals count as attended. Excused absences are excluded.',
                'تاخیر سے آمد کو حاضری شمار کیا جاتا ہے۔ منظور شدہ رخصت شامل نہیں ہے۔'
              )}
            </p>
            <ul className="max-h-60 overflow-auto">
              {row.meetings?.map((m) => (
                <li key={m.day + m.starts} className="flex flex-wrap justify-between gap-2 py-1">
                  <bdi className="font-mono text-sm">
                    {m.day} · {m.starts}
                  </bdi>
                  <StatusPill
                    status={m.status}
                    tone={m.status === 'ABSENT' ? 'warning' : 'neutral'}
                    label={attendance[m.status]?.[ur ? 1 : 0]}
                  />
                </li>
              ))}
            </ul>
            {row.breakdown && (
              <>
                <h3 className="mt-4 font-semibold">
                  {t('Original weighted result', 'وزن کے مطابق اصل نتیجہ')} · {row.computed_mark}%
                </h3>
                <ul>
                  {row.breakdown.map((item) => (
                    <li
                      key={item.assessment}
                      className="flex flex-wrap justify-between gap-2 py-1 text-sm"
                    >
                      <span>
                        {item.assessment} ({item.weight}%)
                      </span>
                      <bdi className="tabular-nums">
                        {item.score} / {item.maximum}
                      </bdi>
                    </li>
                  ))}
                </ul>
                <p className="text-sm text-text-muted">
                  {t(
                    'Published results include any approved grade revisions.',
                    'جاری کردہ نتائج میں منظور شدہ ترامیم شامل ہیں۔'
                  )}
                </p>
              </>
            )}
          </details>
        );
      })}
    </SectionCard>
  );
}
