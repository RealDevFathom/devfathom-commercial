import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { LicenceRenewalBanner } from '@/components/pharmacy/licence-renewal-banner';
import { pharmacyRegulatoryFixture } from '@/lib/test-support/pharmacy-regulatory';
import {
  assertBranchMayOperate,
  BranchOperationDeniedError,
  evaluateBranchRegulatoryStatus,
} from './regulatory';
import { licenceRenewalReminders } from './licence-renewal';

const validTo = new Date('2026-12-31T00:00:00Z');
it.each([
  ['2026-12-31T04:59:00+05:00', false],
  ['2026-12-31T05:00:00+05:00', false],
  ['2026-12-31T23:59:00+05:00', false],
  ['2027-01-01T00:00:00+05:00', true],
] as const)('agrees on both credentials at %s in Karachi', (instant, expired) => {
  const at = new Date(instant);
  const timeZone = 'Asia/Karachi';
  const { profile, rules } = pharmacyRegulatoryFixture('test-branch');
  const from = new Date('2026-01-01');
  const later = new Date('2028-01-01');
  for (const licence of [true, false]) {
    const state = {
      ...profile,
      ruleSet: rules,
      auditDenied: vi.fn(),
      licenceValidFrom: from,
      qualifiedPersonValidFrom: from,
      licenceValidTo: licence ? validTo : later,
      qualifiedPersonValidTo: licence ? later : validTo,
    };
    const sell = () =>
      assertBranchMayOperate(state, { name: 'pharmacy.sale.create', at, timeZone });
    if (expired)
      expect(sell).toThrow(
        new BranchOperationDeniedError(
          licence ? 'LICENCE_INVALID' : 'QUALIFIED_PERSON_COVERAGE_MISSING'
        )
      );
    else expect(sell).not.toThrow();
    expect(evaluateBranchRegulatoryStatus(state, true, at, undefined, timeZone)).toMatchObject({
      inForce: !expired,
      licenceExpired: licence && expired,
      qualifiedPersonCoverageExpired: !licence && expired,
    });
  }
  const reminders = licenceRenewalReminders(
    [{ kind: 'BRANCH_LICENCE', validTo, holder: 'Sample branch', reference: 'Q1' }],
    at,
    timeZone
  );
  render(<LicenceRenewalBanner reminders={reminders} />);
  expect(screen.getByText(expired ? 'Expired' : 'Last day today')).toBeInTheDocument();
});

it('uses local midnight after the New York fall-back day, independently of supplier expiry', () => {
  const validTo = new Date('2026-11-01T00:00:00Z');
  const subjects = [
    { kind: 'BRANCH_LICENCE', validTo, holder: 'Test branch', reference: 'Q1' },
    { kind: 'SUPPLIER_LICENCE', validTo, holder: 'Test supplier', reference: 'S1' },
  ] as const;
  for (const [instant, daysLeft, stage] of [
    ['2026-11-02T04:59:59Z', 0, 7],
    ['2026-11-02T05:00:00Z', -1, 0],
  ] as const) {
    const reminders = licenceRenewalReminders(subjects, new Date(instant), 'America/New_York');
    expect(reminders.find((row) => row.kind === 'BRANCH_LICENCE')).toMatchObject({
      daysLeft,
      stage,
    });
    expect(reminders.find((row) => row.kind === 'SUPPLIER_LICENCE')).toMatchObject({ stage: 0 });
  }
});

it('shows an expired supplier first when a branch credential with the same date is still valid', () => {
  const reminders = licenceRenewalReminders(
    [
      { kind: 'BRANCH_LICENCE', holder: 'Test branch', reference: 'Q1', validTo },
      { kind: 'SUPPLIER_LICENCE', holder: 'Test supplier', reference: 'S1', validTo },
    ],
    new Date('2026-12-31T05:00:00+05:00'),
    'Asia/Karachi'
  );
  expect(reminders.map(({ kind, stage }) => [kind, stage])).toEqual([
    ['SUPPLIER_LICENCE', 0],
    ['BRANCH_LICENCE', 7],
  ]);
});
