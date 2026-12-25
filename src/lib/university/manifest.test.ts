import { describe, it, expect } from 'vitest';
import { splitCohort, reconcileHistoricalManifest } from './manifest';
import { historicalSnapshot, transcriptForPrint } from './transcript';
import { rowSelection } from './register';

function file(n: number) {
  return {
    format: 1,
    controls: {
      students: n,
      activeStudents: n,
      enrollments: n,
      transcripts: 0,
      openingDebitPaisa: 0,
      openingCreditPaisa: 0,
    },
    students: Array.from({ length: n }, (_, i) => ({
      legacyId: 'old-' + i,
      email: 'student' + i + '@example.test',
      fullName: 'Student ' + i,
      intakeId: 'current',
      status: 'ACTIVE',
      matriculatedOn: '2024-01-01',
      participation: [{ sectionId: 'CS101', recordedOn: '2024-02-01', mark: 70 }],
    })),
  };
}

describe('Historical files', () => {
  it('reconciles and partitions the licensed cohort without changing the source order', () => {
    const source = file(25000);
    const { chunks } = splitCohort(source);
    expect(chunks).toHaveLength(500);
    expect(
      chunks.flatMap((chunk) => reconcileHistoricalManifest(chunk).students.map((s) => s.legacyId))
    ).toEqual(source.students.map((s) => s.legacyId));
  }, 30000);
  it('blocks duplicates crossing a part boundary and broken whole-file controls', () => {
    const source = file(51);
    source.students[50].email = source.students[0].email.toUpperCase();
    expect(() => splitCohort(source)).toThrow(/distinct/);
    expect(() => splitCohort({ ...file(52), controls: source.controls })).toThrow(/Reconciliation/);
  });
  it('keeps approved snapshots intact and avoids fabricating missing award details', () => {
    const snapshot = {
      cohort: { student: 'Graduate', program: 'BS' },
      courses: [{ code: 'CS101', course: 'Intro', mark: 87 }],
    };
    expect(transcriptForPrint({ type: 'historic-issued-transcript', snapshot })).toEqual(snapshot);
    expect(
      transcriptForPrint({ type: 'historic-issued-transcript', snapshot: { awardedCredits: 3 } })
    ).toBeNull();
    expect(historicalSnapshot.safeParse({ ...snapshot, courses: [] }).success).toBe(false);
  });
  it('only preselects server-recognized references from the selected record', () => {
    expect(rowSelection('imports', { id: 'i', digest: 'sha', role: 'admin' })).toEqual({
      batchId: 'i',
      digest: 'sha',
    });
    expect(
      rowSelection('services', { record: 'Pending signatures', reference: 'pending', details: {} })
    ).toEqual({ reference: 'pending' });
  });
});
