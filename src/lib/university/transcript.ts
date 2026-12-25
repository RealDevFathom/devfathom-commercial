import { z } from 'zod';

const line = z.record(z.string(), z.json());
const issued = z
  .object({
    cohort: z
      .object({ student: z.string().trim().min(1), program: z.string().trim().min(1) })
      .passthrough(),
    courses: z
      .array(line.refine((row) => typeof row.code === 'string' && typeof row.course === 'string'))
      .min(1),
    cgpa: z.number().nullable().optional(),
    progress: z
      .object({ earnedCredits: z.number().optional(), requiredCredits: z.number().optional() })
      .optional(),
    term_gpas: z
      .array(z.object({ term: z.string(), gpa: z.number().nullable(), credits: z.number() }))
      .optional(),
    transfers: z.array(line).optional(),
  })
  .passthrough();

/** Older registers sometimes supply only an aggregate. Never turn that into a
 * printable credential or recompute the original from today's curriculum. */
export const historicalSnapshot = z.union([
  issued,
  line.refine(
    (v) =>
      !('courses' in v || 'cohort' in v) &&
      (typeof v.credits === 'number' || typeof v.awardedCredits === 'number')
  ),
]);
export function transcriptForPrint(raw: Record<string, unknown>) {
  const historic = raw.type === 'historic-issued-transcript';
  const parsed = issued.safeParse(historic ? raw.snapshot : raw);
  if (!parsed.success) return null;
  return parsed.data;
}
