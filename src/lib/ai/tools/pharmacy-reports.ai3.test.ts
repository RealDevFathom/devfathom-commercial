import { withReach } from '../../../../tests/helpers/branch-reach-fakes';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const denied = new Set<string>();
const abacCan = vi.fn(async (_subject: unknown, action: string) => !denied.has(action));
vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: (...args: [unknown, string]) => abacCan(...args),
}));
const readCashClose = vi.fn();
vi.mock('@/lib/pharmacy/cash-close-check-operations', () => ({
  readPharmacyCashCloseCheck: (...args: unknown[]) => readCashClose(...args),
}));

import { createAssistantHelpers } from '@/lib/ai/context';
import { checkGrounding, GroundingEvidence } from '@/lib/ai/grounding';
import { buildPharmacyReportTools } from './pharmacy-reports';

const branchFindMany = vi.fn();
const queryRaw = vi.fn();
const count = vi.fn();
const orgFind = vi.fn();

function tools() {
  const db = {
    user: { findUnique: async () => ({ organizationRole: null }) },
    organization: { findUnique: orgFind },
    pharmacyBranch: { findMany: branchFindMany },
    $queryRaw: queryRaw,
    pharmacyRecallNotice: { count },
    pharmacySupplierClaim: { count },
    pharmacyReceivingException: { count },
    branchRegulatoryProfile: { count },
  };
  return buildPharmacyReportTools(
    createAssistantHelpers(
      {
        organizationId: 'org_1',
        userId: 'user_1',
        role: 'ADMIN',
        enabledModules: ['pharmacy-reports', 'pharmacy-procurement'],
      },
      // OW4: a role ADMIN assigned to the branches these tests ask about.
      withReach(db as never, 'admin', {
        branches: ['branch_1', 'branch_2'],
        assigned: ['branch_1', 'branch_2'],
      })
    )
  );
}
const run = (name: string, input: unknown) =>
  (tools()[name].execute as (i: unknown) => Promise<Record<string, unknown>>)(input);

const period = { from: '2026-09-01', to: '2026-09-07' };
const toolCalls: Record<string, unknown> = {
  askPharmacyOwnerQuestion: { topic: 'sales', branch: 'Main Pharmacy', ...period },
  askPharmacyReports: { metricKeys: ['salesMinor'], branch: 'Main Pharmacy', ...period },
  askPharmacyWorkPacks: {
    report: 'daily_work_pack',
    branch: 'Main Pharmacy',
    ...period,
    asOf: '2026-09-08T00:00:00Z',
  },
  askPharmacyCashCloseCheck: { branch: 'Main Pharmacy', businessDate: '2026-09-05' },
  askPharmacyFinanceInsights: {
    report: 'leakage',
    branch: 'Main Pharmacy',
    ...period,
  },
  askPharmacyBusinessInsights: {
    report: 'margin_comparison',
    branch: 'Main Pharmacy',
    ...period,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  denied.clear();
  branchFindMany.mockResolvedValue([
    { id: 'branch_1', name: 'Main Pharmacy', businessDayEndsAtHistory: [] },
    { id: 'branch_2', name: 'Gulberg', businessDayEndsAtHistory: [] },
  ]);
  orgFind.mockResolvedValue({ timezone: 'Asia/Karachi', currency: 'PKR' });
  queryRaw.mockResolvedValue([]);
  count.mockResolvedValue(0);
});

describe('AI3: explicit ABAC denial on an ADMIN refuses every pharmacy tool', () => {
  it.each(Object.keys(toolCalls))('%s refuses when reports:operational is denied', async (name) => {
    denied.add('reports:operational');
    const result = await run(name, toolCalls[name]);
    expect(result.kind).toBe('refusal');
    expect(readCashClose).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it.each(Object.keys(toolCalls).filter((n) => n !== 'askPharmacyWorkPacks'))(
    '%s refuses when reports:financial is denied',
    async (name) => {
      denied.add('reports:financial');
      const result = await run(name, toolCalls[name]);
      expect(result.kind).toBe('refusal');
      expect(readCashClose).not.toHaveBeenCalled();
    }
  );
});

describe('AI3: money carries the organisation currency and a display amount', () => {
  it('states sales in rupees and labels the real period', async () => {
    queryRaw.mockResolvedValue([{ salesMinor: 558000 }]);
    const result = await run('askPharmacyReports', toolCalls.askPharmacyReports);
    expect(result.kind).toBe('answer');
    const claim = (result.claims as Record<string, unknown>[])[0];
    expect(claim.currency).toBe('PKR');
    expect(claim.display).toBe('Rs 5,580');
    expect(claim.label).toBe('Sales, 2026-09-01 to 2026-09-07');
    // The formatted figure and the integer minor units are both grounded.
    const evidence = new GroundingEvidence();
    evidence.addToolOutput(result);
    expect(checkGrounding('Sales for the week were Rs 5,580.', evidence).ok).toBe(true);
    expect(checkGrounding('Sales for the week were Rs 5,581.', evidence).ok).toBe(false);
  });

  it('keeps "Today\'s sales" only for the current business day', async () => {
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' });
    const result = await run('askPharmacyReports', {
      metricKeys: ['salesMinor'],
      branch: 'Main Pharmacy',
      from: day,
      to: day,
    });
    expect((result.claims as Record<string, unknown>[])[0].label).toBe("Today's sales");
  });

  it('adds currency and display amounts to the cash-close totals', async () => {
    readCashClose.mockResolvedValue({
      policyVersion: 'p',
      businessDate: '2026-09-05',
      currency: 'PKR',
      closed: true,
      totals: { cashExpectedMinor: 558000, cashCountedMinor: 550000, cashVarianceMinor: -8000 },
      findings: [],
      narrative: 'n',
    });
    const result = await run('askPharmacyCashCloseCheck', toolCalls.askPharmacyCashCloseCheck);
    expect(result.kind).toBe('answer');
    expect(result.currency).toBe('PKR');
    expect(result.totalsDisplay).toMatchObject({
      cashExpectedMinor: 'Rs 5,580',
      cashVarianceMinor: '-Rs 80',
    });
  });
});

describe('AI3: unknown branch is not reported as an authorisation failure', () => {
  it.each(['askPharmacyReports', 'askPharmacyCashCloseCheck', 'askPharmacyWorkPacks'])(
    '%s says the branch was not found and lists the visible branches',
    async (name) => {
      const input = { ...(toolCalls[name] as object), branch: 'مین فارمیسی' };
      const result = await run(name, input);
      expect(String(result.message)).toContain('I could not find a branch called');
      expect(String(result.message)).toContain('Main Pharmacy');
      expect(String(result.message)).not.toContain('authorized');
    }
  );

  it('matches names ignoring case and surrounding whitespace', async () => {
    queryRaw.mockResolvedValue([{ salesMinor: 100 }]);
    const result = await run('askPharmacyReports', {
      ...(toolCalls.askPharmacyReports as object),
      branch: '  MAIN pharmacy ',
    });
    expect(result.kind).toBe('answer');
  });
});
