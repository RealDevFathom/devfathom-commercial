import { z } from 'zod';
import { historicalSnapshot } from './transcript';
const reference = z.string().trim().min(1).max(120);
const day = z.iso.date();
const controlsSchema = z.strictObject({
  students: z.int().nonnegative(),
  activeStudents: z.int().nonnegative(),
  enrollments: z.int().nonnegative(),
  transcripts: z.int().nonnegative(),
  openingDebitPaisa: z.int().nonnegative(),
  openingCreditPaisa: z.int().nonnegative(),
});
const studentSchema = z.strictObject({
  legacyId: reference,
  existingPersonId: reference.optional(),
  email: z.email().max(254).toLowerCase(),
  fullName: z.string().trim().min(1).max(200),
  intakeId: reference,
  status: z.enum(['ACTIVE', 'WITHDRAWN', 'GRADUATED']),
  matriculatedOn: day,
  endedOn: day.optional(),
  participation: z
    .array(
      z.strictObject({
        sectionId: reference,
        recordedOn: day,
        mark: z.int().min(0).max(100).optional(),
      })
    )
    .max(100),
  transcript: z
    .strictObject({
      sourceReference: reference,
      issuedOn: day,
      version: reference,
      documentSha256: z.string().regex(/^[a-f0-9]{64}$/),
      snapshot: historicalSnapshot,
    })
    .optional(),
  openingBalance: z
    .strictObject({
      reference: reference.max(100),
      signedPaisa: z.int().refine((n) => n !== 0, 'Omit zero balances.'),
      asOf: day,
    })
    .optional(),
});
const manifestSchema = z.strictObject({
  format: z.literal(1),
  controls: controlsSchema,
  students: z.array(studentSchema).min(1).max(50),
});
export type Manifest = z.infer<typeof manifestSchema>;
export type Student = Manifest['students'][number];
export function reconcileHistoricalManifest(value: unknown): Manifest {
  return validate(value, false);
}
function validate(value: unknown, file: boolean): Manifest {
  const schema = file
    ? manifestSchema.extend({ students: z.array(studentSchema).min(1).max(100000) })
    : manifestSchema;
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new Error('Invalid import format at ' + parsed.error.issues[0].path.join('.') + '.');
  const manifest = parsed.data;
  checkControls(manifest, file);
  return manifest;
}
function totals(students: Student[]) {
  const actual = {
    students: students.length,
    activeStudents: 0,
    enrollments: 0,
    transcripts: 0,
    openingDebitPaisa: 0,
    openingCreditPaisa: 0,
  };
  const keys = new Set<string>(),
    emails = new Set<string>(),
    balances = new Set<string>(),
    people = new Set<string>();
  for (const row of students) {
    if (
      keys.has(row.legacyId) ||
      emails.has(row.email) ||
      (row.existingPersonId && people.has(row.existingPersonId))
    )
      throw new Error('Each batch must identify distinct students and verified email addresses.');
    keys.add(row.legacyId);
    emails.add(row.email);
    if (row.existingPersonId) people.add(row.existingPersonId);
    if (
      (row.status === 'ACTIVE') === !!row.endedOn ||
      (row.endedOn && row.endedOn < row.matriculatedOn)
    )
      throw new Error('Historical status and program dates do not agree.');
    if (new Set(row.participation.map((x) => x.sectionId)).size !== row.participation.length)
      throw new Error('A student section is repeated.');
    if (
      row.participation.some(
        (x) => x.recordedOn < row.matriculatedOn || (row.endedOn && x.recordedOn > row.endedOn)
      )
    )
      throw new Error('Participation falls outside program membership.');
    if (row.transcript && row.transcript.issuedOn < row.matriculatedOn)
      throw new Error('Transcript predates matriculation.');
    actual.activeStudents += Number(row.status === 'ACTIVE');
    actual.enrollments += row.participation.length;
    actual.transcripts += Number(!!row.transcript);
    if (row.openingBalance) {
      if (balances.has(row.openingBalance.reference))
        throw new Error('Duplicate opening balance reference.');
      balances.add(row.openingBalance.reference);
      actual.openingDebitPaisa += Math.max(0, row.openingBalance.signedPaisa);
      actual.openingCreditPaisa += Math.max(0, -row.openingBalance.signedPaisa);
    }
  }
  return actual;
}
function checkControls(manifest: Manifest, file: boolean) {
  const actual = totals(manifest.students);
  if (!file && actual.enrollments > 250)
    throw new Error('Split batches with more than 250 section records.');
  for (const key of Object.keys(actual) as (keyof typeof actual)[]) {
    if (!Number.isSafeInteger(actual[key]) || actual[key] !== manifest.controls[key])
      throw new Error('Reconciliation failed for ' + key + '.');
  }
  return manifest;
}

/** Validate the complete file (including cross-chunk duplicates) before any
 * requests, then split deterministically under the server action limits. */
export function splitCohort(input: unknown) {
  const { students, controls } = validate(input, true);
  const chunks: Manifest[] = [];
  let group: Student[] = [],
    enrollments = 0,
    bytes = 0;
  const append = () => {
    if (group.length) chunks.push({ format: 1, students: group, controls: totals(group) });
    group = [];
    enrollments = 0;
    bytes = 0;
  };
  const encoder = new TextEncoder();
  for (const student of students) {
    const size = encoder.encode(JSON.stringify(student)).length + 1;
    if (size > 225000)
      throw new Error('One student exceeds the import limit. Review ' + student.legacyId + '.');
    if (
      group.length === 50 ||
      enrollments + student.participation.length > 250 ||
      bytes + size > 225000
    )
      append();
    group.push(student);
    bytes += size;
    enrollments += student.participation.length;
  }
  append();
  return { chunks, controls };
}
