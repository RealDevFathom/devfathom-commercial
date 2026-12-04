import { describe, expect, it } from 'vitest';

import type { CashCloseFinding } from './cash-close-check';
import { buildShiftHandover, type ShiftHandoverFacts } from './shift-handover';

const emptyDrawer = {
  pendingRx: 0,
  openOrders: 0,
  restockPromises: 0,
  expectedMinor: 0,
  countedMinor: 0,
  varianceMinor: 0,
} satisfies ShiftHandoverFacts;

const noRules = 'No existing cash-close rule flagged this branch/day.';

describe('buildShiftHandover', () => {
  it('writes a draft for the supplied business date with separate outstanding counts', () => {
    const facts = {
      pendingRx: 2,
      openOrders: 3,
      restockPromises: 5,
      expectedMinor: 1200,
      countedMinor: 1234,
      varianceMinor: 34,
    };
    const lines = buildShiftHandover(facts, '2028-02-29', 'GBP', []).split('\n');

    expect(lines.slice(0, 2)).toEqual([
      'Shift handover — drawer closed on business date 2028-02-29',
      'Draft for internal review. Outstanding work is current at preparation time.',
    ]);
    expect(lines).toContain('Pending Rx: 2 emergency supplies awaiting their prescription.');
    expect(lines).toContain(
      'Promised items: 3 unfinished customer orders; 5 independent restock promises.'
    );
    expect(lines).toContain(
      'Drawer cash: GBP 12.34 counted; GBP 12.00 expected; signed variance GBP 0.34.'
    );
  });

  it('reports zero work and zero money and explicitly says when there are no findings', () => {
    const lines = buildShiftHandover(emptyDrawer, '2026-01-01', 'USD', []).split('\n');

    expect(lines).toContain('Pending Rx: 0 emergency supplies awaiting their prescription.');
    expect(lines).toContain(
      'Promised items: 0 unfinished customer orders; 0 independent restock promises.'
    );
    expect(lines).toContain(
      'Drawer cash: USD 0.00 counted; USD 0.00 expected; signed variance USD 0.00.'
    );
    const heading = lines.indexOf('Branch/day cash-close review (may include other drawers):');
    expect(heading).toBeGreaterThan(0);
    expect(lines[heading + 1]).toBe(noRules);
  });

  it.each([
    [99, 100, -1, 'USD 0.99 counted; USD 1.00 expected; signed variance -USD 0.01.'],
    [100, 99, 1, 'USD 1.00 counted; USD 0.99 expected; signed variance USD 0.01.'],
    [0, -1, 1, 'USD 0.00 counted; -USD 0.01 expected; signed variance USD 0.01.'],
  ])(
    'formats signed minor units for counted %i, expected %i and variance %i',
    (countedMinor, expectedMinor, varianceMinor, expected) => {
      const note = buildShiftHandover(
        { ...emptyDrawer, countedMinor, expectedMinor, varianceMinor },
        '2026-01-01',
        'USD',
        []
      );

      expect(note.split('\n')).toContain(`Drawer cash: ${expected}`);
    }
  );

  it('preserves supplied finding order and leaves out structured evidence and the empty fallback', () => {
    const findings: CashCloseFinding[] = [
      {
        kind: 'REFUND_RATE',
        severity: 'REVIEW',
        subject: { refundId: 'synthetic-refund-id' },
        exactNumbers: { totalMinor: 123456 },
        explanation: 'Review the refund rate.',
      },
      {
        kind: 'CLOSE_VARIANCE',
        severity: 'URGENT',
        subject: {},
        exactNumbers: {},
        explanation: 'Review the close variance.',
      },
      {
        kind: 'ACTOR_CONCENTRATION',
        severity: 'NOTICE',
        subject: {},
        exactNumbers: {},
        explanation: 'Review the concentration.',
      },
    ];
    const note = buildShiftHandover(emptyDrawer, '2026-01-01', 'USD', findings);
    const lines = note.split('\n');
    const heading = lines.indexOf('Branch/day cash-close review (may include other drawers):');

    expect(heading).toBeGreaterThan(0);
    expect(lines.slice(heading + 1)).toEqual([
      'REVIEW: Review the refund rate.',
      'URGENT: Review the close variance.',
      'NOTICE: Review the concentration.',
      'Discount anomalies are not covered by the existing cash-close check.',
      'Review outstanding work and these prompts before handing over. They are not findings of misconduct.',
    ]);
    expect(note).not.toContain(noRules);
    expect(note).not.toContain('synthetic-refund-id');
    expect(note).not.toContain('123456');
  });

  it('renders the maximum safe integer count without truncating it', () => {
    const note = buildShiftHandover(
      { ...emptyDrawer, pendingRx: Number.MAX_SAFE_INTEGER },
      '2026-01-01',
      'USD',
      []
    );
    expect(note.split('\n')).toContain(
      'Pending Rx: 9007199254740991 emergency supplies awaiting their prescription.'
    );
  });

  it('preserves every cent in safe integer amounts near the upper boundary', () => {
    const expectedMinor = Number.MAX_SAFE_INTEGER - 1;
    const note = buildShiftHandover(
      { ...emptyDrawer, expectedMinor, varianceMinor: -expectedMinor },
      '2026-01-01',
      'USD',
      []
    );
    expect(note.split('\n')).toContain(
      'Drawer cash: USD 0.00 counted; USD 90071992547409.90 expected; signed variance -USD 90071992547409.90.'
    );
  });

  it.each([
    ['countedMinor', Number.MAX_SAFE_INTEGER + 1],
    ['expectedMinor', Number.MIN_SAFE_INTEGER - 1],
    ['varianceMinor', 0.5],
  ] as const)('refuses an unsafe amount in %s', (field, value) => {
    expect(() =>
      buildShiftHandover({ ...emptyDrawer, [field]: value }, '2026-01-01', 'PKR', [])
    ).toThrow(/safe integer/i);
  });
});
