import { describe, expect, it } from 'vitest';
import {
  hasPlatformApproval,
  platformApprovalInEffect,
  platformApprovalWaivesBranchGate,
  readPlatformApprovalChecks,
  type PlatformApprovalFacts,
} from './platform-approval';

const approvedAt = new Date('2026-11-18T12:00:00.000Z');
const approved = { status: 'ACTIVE', vertical: 'PHARMACY', platformApprovedAt: approvedAt };

describe('platform approval facts and operating gates', () => {
  it.each(['ONBOARDING', 'ACTIVE', 'GRACE'])('waives the branch gate during %s', (status) => {
    const pharmacy = { ...approved, status };
    expect(hasPlatformApproval(pharmacy)).toBe(true);
    expect(platformApprovalInEffect(pharmacy)).toBe(true);
    expect(platformApprovalWaivesBranchGate(pharmacy)).toBe(true);
  });

  it.each(['PROSPECT', 'SUSPENDED', 'TERMINATED', 'PURGING', 'PURGED', '', 'active', 'UNKNOWN'])(
    'retains the fact but does not waive the branch gate during "%s"',
    (status) => {
      const pharmacy = { ...approved, status };
      expect(hasPlatformApproval(pharmacy)).toBe(true);
      expect(platformApprovalInEffect(pharmacy)).toBe(false);
      expect(platformApprovalWaivesBranchGate(pharmacy)).toBe(false);
    }
  );

  const refused: Array<[string, PlatformApprovalFacts | null | undefined]> = [
    ['missing organization', undefined],
    ['null organization', null],
    ['omitted approval timestamp', { status: 'ACTIVE', vertical: 'PHARMACY' }],
    ['withdrawn approval', { ...approved, platformApprovedAt: null }],
    ['empty approval timestamp', { ...approved, platformApprovedAt: '' }],
    ['another vertical', { ...approved, vertical: 'HOSPITALITY' }],
    ['null vertical', { ...approved, vertical: null }],
    ['empty vertical', { ...approved, vertical: '' }],
    ['case-mismatched vertical', { ...approved, vertical: 'pharmacy' }],
  ];

  it.each(refused)('does not grant approval or a gate waiver for %s', (_name, organization) => {
    expect(hasPlatformApproval(organization)).toBe(false);
    expect(platformApprovalInEffect(organization)).toBe(false);
    expect(platformApprovalWaivesBranchGate(organization)).toBe(false);
  });

  it('accepts an organization projection without the vertical field', () => {
    expect(
      platformApprovalWaivesBranchGate({ status: 'ACTIVE', platformApprovedAt: approvedAt })
    ).toBe(true);
  });

  it.each([
    ['Unix epoch Date', new Date(0)],
    ['pre-epoch Date', new Date(-1)],
    ['millisecond-precision ISO text', '2026-11-18T12:00:00.001Z'],
  ])('treats %s as a recorded fact, not an expiry or rounded elapsed time', (_name, time) => {
    expect(hasPlatformApproval({ ...approved, platformApprovedAt: time })).toBe(true);
    expect(platformApprovalInEffect({ ...approved, platformApprovedAt: time })).toBe(true);
  });

  it('restores the waiver when a suspended pharmacy resumes with its approval intact', () => {
    expect(platformApprovalWaivesBranchGate({ ...approved, status: 'SUSPENDED' })).toBe(false);
    expect(platformApprovalWaivesBranchGate(approved)).toBe(true);
    expect(platformApprovalWaivesBranchGate({ ...approved, platformApprovedAt: null })).toBe(false);
  });
});

describe('readPlatformApprovalChecks', () => {
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['non-array object', { key: 'SETUP', label: 'Setup' }],
    ['serialized array', '[]'],
    ['zero', 0],
    ['negative number', -1],
    ['empty array', []],
  ])('returns no checks for %s', (_name, value) => {
    expect(readPlatformApprovalChecks(value)).toEqual([]);
  });

  it('drops non-records and ill-typed fields, preserving valid check order and only key and label', () => {
    expect(
      readPlatformApprovalChecks([
        null,
        false,
        0,
        'SETUP',
        [],
        {},
        { key: 'NO_LABEL' },
        { label: 'No key' },
        { key: 0, label: 'Numeric key' },
        { key: 'NUMERIC_LABEL', label: -1 },
        { key: 'SETUP', label: 'Setup', extra: 'not part of the record' },
        { key: 'PREMISES', label: 'Premises and licences' },
      ])
    ).toEqual([
      { key: 'SETUP', label: 'Setup' },
      { key: 'PREMISES', label: 'Premises and licences' },
    ]);
  });

  // Known bug: blank strings pass the type check and render as blank list items or keys.
  it.fails('drops checks that have a blank key or label', () => {
    expect(
      readPlatformApprovalChecks([
        { key: '', label: 'No key' },
        { key: 'NO_LABEL', label: '' },
        { key: 'PREMISES', label: 'Premises and licences' },
      ])
    ).toEqual([{ key: 'PREMISES', label: 'Premises and licences' }]);
  });
});
