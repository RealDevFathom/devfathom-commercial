import { TRPCError } from '@trpc/server';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// OW4: these pages offer the branches the person reaches. The reach rule has its own tests; here
// the person reaches every branch the page lists.
const reachMock = vi.hoisted((): { reaches: (id: string) => boolean } => ({ reaches: () => true }));
vi.mock('@/lib/pharmacy/finance-branch-reach', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/finance-branch-reach')>()),
  reachedBranchFilter: async () => (id: string) => reachMock.reaches(id),
}));
import PharmacyFinancePage from './page';
import { MarginComparisonSection } from './margin-comparison';
import { LedgerReportsSection } from './ledger-reports';
import { FinancialStatements } from './financial-statements';
import { PageHeader } from '@/components/ui/page-header';
import { createTRPCContext } from '@/server/trpc';

vi.mock('@/components/pharmacy/counter/manual-payment-settings-panel', () => ({
  ManualPaymentSettingsPanel: () => null,
}));
vi.mock('@/components/pharmacy/counter/khata-reminder-settings-panel', () => ({
  KhataReminderSettingsPanel: () => null,
}));
vi.mock('@/components/pharmacy/counter/discount-maximum-panel', () => ({
  DiscountMaximumPanel: () => null,
}));
vi.mock('@/components/pharmacy/counter/day-end-hour-panel', () => ({
  DayEndHourPanel: () => null,
}));
vi.mock('@/components/pharmacy/counter/bill-discount-setting-panel', () => ({
  BillDiscountSettingPanel: () => null,
}));

const mocks = vi.hoisted(() => ({
  financialStatements: vi.fn(),
  branches: vi.fn(),
  workspace: vi.fn(),
  marginComparison: vi.fn(),
  perpetualValuation: vi.fn(),
  grossMargin: vi.fn(),
  leakageReport: vi.fn(),
  post: vi.fn(),
  importBankLine: vi.fn(),
  reconcile: vi.fn(),
  publishTaxProfile: vi.fn(),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: vi.fn().mockResolvedValue({ session: { user: { role: 'ADMIN' } } }),
}));
vi.mock('@/server/trpc', () => ({
  createTRPCContext: vi.fn().mockImplementation(async () => ({
    session: { user: { role: 'ADMIN' } },
    entitlements: { organizationId: 'organization_1' },
    db: { pharmacyBranch: { findMany: mocks.branches } },
  })),
}));
vi.mock('@/server/routers/pharmacy-finance', () => ({
  pharmacyFinanceRouter: { createCaller: () => mocks },
}));

type Query = Awaited<Parameters<typeof PharmacyFinancePage>[0]['searchParams']>;

function sectionProps<P>(tree: ReactNode, component: (props: P) => unknown): P {
  let found: ReactElement<P> | undefined;
  function visit(node: ReactNode) {
    Children.forEach(node, (child) => {
      if (!isValidElement<{ children?: ReactNode }>(child)) return;
      if (child.type === component) found = child as ReactElement<P>;
      else visit(child.props.children);
    });
  }
  visit(tree);
  if (!found) throw new Error('Expected finance section in parent page');
  return found.props;
}

function getForm(element: ReactElement) {
  const container = document.createElement('div');
  container.innerHTML = renderToStaticMarkup(element);
  const form = container.querySelector('form');
  if (!form) throw new Error('Expected GET form');
  expect(form.method).toBe('get');
  expect(form.getAttribute('action')).toBe('/pharmacy/finance');
  return form;
}

function submit(form: HTMLFormElement): Query {
  const params = new URLSearchParams();
  new FormData(form).forEach((value, key) => params.append(key, String(value)));
  return Object.fromEntries(new URLSearchParams(params.toString()));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-12T12:00:00Z'));
  vi.clearAllMocks();
  reachMock.reaches = () => true;
  mocks.branches.mockResolvedValue([
    { id: 'branch_1', name: 'Main' },
    { id: 'branch_2', name: 'Second authorized branch' },
  ]);
  mocks.workspace.mockResolvedValue({
    mayManageAccounts: true,
    settlementCandidates: [],
    settlementBatches: [],
    transactions: [],
    bankLines: [],
    taxProfiles: [],
    periods: [],
  });
  for (const reader of [
    mocks.marginComparison,
    mocks.perpetualValuation,
    mocks.grossMargin,
    mocks.leakageReport,
  ])
    reader.mockRejectedValue({ code: 'FORBIDDEN' });
});
afterEach(() => vi.useRealTimers());

it('links the selected finance branch to its balance sheet', async () => {
  const tree = await PharmacyFinancePage({
    searchParams: Promise.resolve({ branch: 'branch_2' }),
  });
  const header = sectionProps(tree, PageHeader);
  const html = renderToStaticMarkup(header.actions as ReactElement);

  expect(html).toContain('/pharmacy/accounts/balance-sheet?branch=branch_2');
  expect(html).toContain('Balance sheet');
});

describe('finance parent GET filter round-trip', () => {
  const ledger = {
    ledgerFrom: '2026-08-01',
    ledgerTo: '2026-08-22',
    ledgerAt: '2026-09-05',
    ledgerBy: 'product',
  };

  it.each([
    {
      name: 'explicit filters and selected authorized branch',
      query: { ...ledger, branch: 'branch_2' },
      invalid: false,
    },
    {
      name: 'missing filters and unauthorized branch fallback',
      query: { branch: 'outside-organization' },
      invalid: false,
    },
    {
      name: 'partial filters',
      query: { ledgerBy: 'line', ledgerAt: '2026-09-01' },
      invalid: false,
    },
    {
      name: 'impossible calendar date',
      query: { ...ledger, ledgerFrom: '2026-02-30' },
      invalid: true,
    },
    { name: 'reversed period', query: { ...ledger, ledgerTo: '2026-07-01' }, invalid: true },
    {
      name: 'future valuation cutoff',
      query: { ...ledger, ledgerAt: '2026-09-13' },
      invalid: true,
    },
    { name: 'invalid grouping', query: { ...ledger, ledgerBy: 'unlisted' }, invalid: true },
    {
      name: 'empty filters remain invalid',
      query: { ledgerFrom: '', ledgerTo: '', ledgerAt: '', ledgerBy: '' },
      invalid: true,
    },
  ])('preserves existing semantics for $name', async ({ query, invalid }) => {
    const initial = await PharmacyFinancePage({
      searchParams: Promise.resolve({
        ...query,
        marginFrom: '2026-09-01',
        marginTo: '2026-09-03',
        notice: 'do not forward',
        kind: 'error',
        arbitrary: 'do not forward',
      }),
    });
    const ledgerBefore = sectionProps(initial, LedgerReportsSection);
    const beforeHtml = renderToStaticMarkup(await LedgerReportsSection(ledgerBefore));
    const readerCalls = [mocks.perpetualValuation, mocks.grossMargin, mocks.leakageReport].map(
      (reader) => [...reader.mock.calls]
    );
    const form = getForm(
      await MarginComparisonSection(sectionProps(initial, MarginComparisonSection))
    );
    for (const [name, value] of Object.entries({
      marginFrom: '2026-09-04',
      marginTo: '2026-09-06',
    }))
      (form.elements.namedItem(name) as HTMLInputElement).value = value;
    const submitted = submit(form);
    const expectedBranch = query.branch === 'branch_2' ? 'branch_2' : 'branch_1';
    const expectedLedger = { ...query } as Query;
    delete expectedLedger.branch;
    expect(submitted).toEqual({
      ...expectedLedger,
      branch: expectedBranch,
      marginFrom: '2026-09-04',
      marginTo: '2026-09-06',
    });
    for (const name of Object.keys(expectedLedger))
      expect((form.elements.namedItem(name) as HTMLInputElement).type).toBe('hidden');

    const next = await PharmacyFinancePage({ searchParams: Promise.resolve(submitted) });
    const ledgerAfter = sectionProps(next, LedgerReportsSection);
    expect({
      ...ledgerAfter,
      marginFrom: ledgerBefore.marginFrom,
      marginTo: ledgerBefore.marginTo,
    }).toEqual(ledgerBefore);
    for (const reader of [mocks.perpetualValuation, mocks.grossMargin, mocks.leakageReport])
      reader.mockClear();
    const afterElement = await LedgerReportsSection(ledgerAfter);
    const afterHtml = renderToStaticMarkup(afterElement);
    expect(afterHtml.includes('id="ledger-filter-error"')).toBe(invalid);
    expect(beforeHtml.includes('id="ledger-filter-error"')).toBe(invalid);
    [mocks.perpetualValuation, mocks.grossMargin, mocks.leakageReport].forEach((reader, index) => {
      expect(reader.mock.calls).toEqual(readerCalls[index]);
      expect(reader).toHaveBeenCalledTimes(invalid ? 0 : 1);
    });
    if (!invalid) {
      expect(mocks.grossMargin).toHaveBeenCalledWith({
        branchId: expectedBranch,
        from: `${submitted.ledgerFrom ?? '2026-08-13'}T00:00:00.000Z`,
        to: `${submitted.ledgerTo ?? '2026-09-13'}T00:00:00.000Z`,
        by: submitted.ledgerBy ?? 'batch',
      });
      expect(mocks.perpetualValuation).toHaveBeenCalledWith({
        branchId: expectedBranch,
        at: `${submitted.ledgerAt ?? '2026-09-12'}T00:00:00.000Z`,
      });
    }
    await MarginComparisonSection(sectionProps(next, MarginComparisonSection));
    expect(mocks.marginComparison).toHaveBeenLastCalledWith({
      branchId: expectedBranch,
      from: '2026-09-04T00:00:00Z',
      to: '2026-09-06T00:00:00Z',
    });
    // The already-working ledger-to-comparison direction retains the chosen dates too.
    expect(submit(getForm(afterElement))).toMatchObject({
      branch: expectedBranch,
      marginFrom: '2026-09-04',
      marginTo: '2026-09-06',
    });
  });
});

describe('shared Finance posting window', () => {
  it('submits both statement dates for the working branch and starts the new window on page one', async () => {
    const preserved = {
      branch: 'branch_2',
      ledgerAt: '2026-09-01',
      ledgerBy: 'product',
      profitBy: 'item',
      marginFrom: '2026-08-01',
      marginTo: '2026-08-15',
    };
    const initial = await PharmacyFinancePage({
      searchParams: Promise.resolve({ ...preserved, journalPage: '3', notice: 'old notice' }),
    });
    const read = async ({ from, to, page }: { from: string; to: string; page: number }) => ({
      from,
      to,
      page,
      accounts: [],
      cashflow: [],
      profitAndLoss: [],
      journalCount: 55,
      freshness: { retrievedAt: new Date() },
      journal: [],
    });
    mocks.financialStatements.mockImplementationOnce(read).mockImplementationOnce(read);
    const form = getForm(await FinancialStatements(sectionProps(initial, FinancialStatements)));
    form.querySelector<HTMLInputElement>('[name="ledgerFrom"]')!.value = '2026-11-01';
    form.querySelector<HTMLInputElement>('[name="ledgerTo"]')!.value = '2026-11-08';
    let submitted: Query = {};
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submitted = submit(form);
    });
    document.body.append(form);
    form.querySelector('button')!.click();
    form.remove();
    expect(submitted).toEqual({ ...preserved, ledgerFrom: '2026-11-01', ledgerTo: '2026-11-08' });

    const next = await PharmacyFinancePage({ searchParams: Promise.resolve(submitted) });
    const statements = await FinancialStatements(sectionProps(next, FinancialStatements));
    expect(mocks.financialStatements).toHaveBeenLastCalledWith({
      branchId: 'branch_2',
      from: '2026-11-01T00:00:00Z',
      to: '2026-11-08T00:00:00Z',
      page: 1,
    });
    expect(sectionProps(next, LedgerReportsSection)).toMatchObject({
      from: '2026-11-01',
      to: '2026-11-08',
    });
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(statements);
    expect(container.textContent).toContain(
      '1 Nov 2026, 12:00 AM UTC to 8 Nov 2026, 12:00 AM UTC (end exclusive)'
    );
    const nextPage = container.querySelector<HTMLAnchorElement>('nav a')!;
    expect(Object.fromEntries(new URL(nextPage.href).searchParams)).toEqual({
      ...submitted,
      journalPage: '2',
    });
  });

  it.each([
    [{}, '2026-08-13', '2026-09-13'],
    [{ ledgerFrom: '2026-09-01' }, '2026-09-01', '2026-09-13'],
    [{ ledgerTo: '2026-09-10' }, '2026-08-13', '2026-09-10'],
    [{ ledgerFrom: '2026-08-20', ledgerTo: '2026-09-02' }, '2026-08-20', '2026-09-02'],
  ] as const)('passes one UTC interval to both readers for %j', async (query, from, to) => {
    // Simulated reader boundary, not database/posting proof.
    const posting = new Date('2026-09-12T12:00:00Z');
    const included: boolean[] = [];
    const readWindow = async (window: { from: string; to: string }) => {
      included.push(posting >= new Date(window.from) && posting < new Date(window.to));
      throw new Error('Fixture boundary captured');
    };
    mocks.financialStatements.mockImplementation(readWindow);
    mocks.grossMargin.mockImplementation(readWindow);
    const tree = await PharmacyFinancePage({ searchParams: Promise.resolve(query) });
    const statements = sectionProps(tree, FinancialStatements);
    const ledger = sectionProps(tree, LedgerReportsSection);
    expect({ from: statements.from, to: statements.to }).toEqual({ from, to });
    expect({ from: ledger.from, to: ledger.to }).toEqual({ from, to });
    await FinancialStatements(statements);
    await LedgerReportsSection(ledger);
    expect(included).toEqual([to === '2026-09-13', to === '2026-09-13']);
    const windows = [mocks.financialStatements, mocks.grossMargin].map((reader) => {
      const input = reader.mock.calls[0][0];
      return [new Date(input.from).toISOString(), new Date(input.to).toISOString()];
    });
    expect(windows[0]).toEqual(windows[1]);
    expect(mocks.perpetualValuation).toHaveBeenCalledWith({
      branchId: 'branch_1',
      at: '2026-09-12T00:00:00.000Z',
    });
  });
});

it('describes the audited self-approval exception on the supplier draft posting action', async () => {
  mocks.workspace.mockResolvedValue({
    ...(await mocks.workspace()),
    maySelfApproveSupplierPayment: true,
    transactions: [
      {
        id: 'pending-supplier',
        reference: 'PAY-1',
        kind: 'SUPPLIER_PAYMENT',
        amountMinor: 1000,
        currency: 'PKR',
        status: 'PENDING',
        supplierDraftFunding: 'CASH',
      },
    ],
  });
  const root = document.createElement('div');
  root.innerHTML = renderToStaticMarkup(
    await PharmacyFinancePage({
      searchParams: Promise.resolve({ branch: 'branch_1' }),
    })
  );
  const submit = root.querySelector(
    'button[aria-describedby="supplier-approval-pending-supplier"]'
  );
  expect(submit?.textContent).toBe('Post payment');
  expect(root.querySelector('#supplier-approval-pending-supplier')?.textContent).toContain(
    'self-approved'
  );
  expect(submit?.closest('form')?.querySelector('[name="pin"]')).toBeNull();
});

describe('DEV-103 native AP payments in recent transactions', () => {
  it('offers no generic reverse for an invoice-directed supplier payment', async () => {
    const posted = {
      id: 'txn_generic',
      reference: 'PAY-GENERIC',
      kind: 'SUPPLIER_PAYMENT',
      counterpartyName: 'Distributor',
      amountMinor: 1_000,
      status: 'POSTED',
      idempotencyKey: 'browser-uuid-1',
    };
    mocks.workspace.mockResolvedValue({
      mayManageAccounts: true,
      settlementCandidates: [],
      settlementBatches: [],
      bankLines: [],
      taxProfiles: [],
      periods: [],
      transactions: [
        posted,
        {
          ...posted,
          id: 'txn_native',
          reference: 'PAY-NATIVE',
          idempotencyKey: 'ap-invoice-payment:pay-command-0001',
        },
      ],
    });
    const html = renderToStaticMarkup(
      (await PharmacyFinancePage({
        searchParams: Promise.resolve({ branch: 'branch_1' }),
      })) as ReactElement
    );
    const rows = html.split('<tr').filter((row) => row.includes('PAY-'));
    const generic = rows.find((row) => row.includes('PAY-GENERIC'))!;
    const native = rows.find((row) => row.includes('PAY-NATIVE'))!;
    expect(generic).toContain('value="txn_generic"');
    expect(native).not.toContain('value="txn_native"');
    expect(native).toContain('reverse it through the invoice settlement');
  });
});

it('keeps one set of payment actions when an exact draft lookup also matches a recent row', async () => {
  const pendingDraft = {
    id: 'txn_pending',
    reference: 'PAY-RECENT',
    kind: 'SUPPLIER_PAYMENT',
    amountMinor: 1000,
    currency: 'PKR',
    status: 'PENDING',
    supplierDraftFunding: 'BANK',
  };
  mocks.workspace.mockResolvedValue({
    ...(await mocks.workspace()),
    pendingDraft,
    transactions: [pendingDraft],
  });
  const html = renderToStaticMarkup(
    await PharmacyFinancePage({
      searchParams: Promise.resolve({ branch: 'branch_1', draftReference: 'PAY-RECENT' }),
    })
  );
  expect(mocks.workspace).toHaveBeenLastCalledWith({
    branchId: 'branch_1',
    draftReference: 'PAY-RECENT',
  });
  expect(html).toContain('If you recorded this draft, another person must post the payment.');
  expect(html).toContain('This draft is in Recent transactions below.');
  expect(html.match(/>Post payment<\/button>/g)).toHaveLength(1);
  expect(html.match(/>Cancel draft<\/button>/g)).toHaveLength(1);
});

describe('QA pack 02: finance page layout and labels', () => {
  const render = async (query: Record<string, string> = {}) =>
    renderToStaticMarkup(await PharmacyFinancePage({ searchParams: Promise.resolve(query) }));

  it('puts Working branch straight under the header, with a jump-link row to the sections', async () => {
    const html = await render();
    const header = html.indexOf('Pharmacy operations');
    const branch = html.indexOf('Working branch');
    const jumps = html.indexOf('aria-label="Jump to a section"');
    expect(header).toBeGreaterThan(-1);
    expect(branch).toBeGreaterThan(header);
    expect(jumps).toBeGreaterThan(branch);
    for (const id of [
      'finance-statements',
      'finance-reports',
      'finance-margin',
      'finance-settings',
    ])
      expect(html).toContain(`href="#${id}"`);
    for (const id of [
      'finance-statements',
      'finance-reports',
      'finance-margin',
      'finance-settings',
    ])
      expect(html).toContain(`id="${id}"`);
  });

  it('draws the Balance sheet header action as a secondary button', async () => {
    const tree = await PharmacyFinancePage({ searchParams: Promise.resolve({}) });
    const html = renderToStaticMarkup(sectionProps(tree, PageHeader).actions as ReactElement);
    expect(html).toContain('bg-secondary');
    expect(html).not.toMatch(/(^|\s)border-border(\s|")/);
  });

  it('shows the tender label, not the provider code, for an unsettled payment', async () => {
    mocks.workspace.mockResolvedValue({
      mayManageAccounts: true,
      settlementCandidates: [
        {
          id: 't1',
          type: 'RAAST',
          provider: 'MANUAL_MERCHANT',
          amountMinor: 1000,
          sale: { receiptNumber: 7 },
          payerName: null,
          providerRef: null,
          referenceSkipped: false,
        },
      ],
      settlementBatches: [],
      transactions: [],
      bankLines: [],
      taxProfiles: [],
      periods: [],
    });
    const html = await render();
    expect(html).not.toContain('MANUAL_MERCHANT');
  });

  it('asks for the tax rate as a percentage and gives touch-size buttons', async () => {
    const html = await render();
    expect(html).toContain('Tax rate (%)');
    expect(html).not.toContain('Rate (0');
    expect(html).toContain('placeholder="18"');
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    // Every action button on the screen is touch size, not just the ones that always render.
    expect(buttons.length).toBeGreaterThanOrEqual(4);
    const small = buttons.filter((button) => !/class="[^"]*(^|[\s"])h-11/.test(button));
    expect(small).toEqual([]);
  });
});

describe('DEV-942 typed finance amounts', () => {
  async function performAction() {
    const tree = await PharmacyFinancePage({ searchParams: Promise.resolve({}) });
    type Perform = (data: FormData, inline?: true) => Promise<void | { message: string }>;
    let perform: Perform | undefined;
    function visit(node: ReactNode) {
      Children.forEach(node, (child) => {
        if (!isValidElement<{ children?: ReactNode; action?: unknown }>(child)) return;
        if (child.type === 'form' && typeof child.props.action === 'function')
          perform = child.props.action as Perform;
        else visit(child.props.children);
      });
    }
    visit(tree);
    if (!perform) throw new Error('Expected the finance posting action');
    return perform;
  }

  it('returns the invalid rate refusal in place instead of navigating away from the tax draft', async () => {
    const perform = await performAction();
    const data = new FormData();
    data.set('branchId', 'branch_1');
    data.set('action', 'tax');
    data.set('rate', '101');

    await expect(perform(data, true)).resolves.toEqual({
      message: 'The tax rate must be between 0 and 100 percent.',
    });
    expect(mocks.publishTaxProfile).not.toHaveBeenCalled();
  });

  it('returns a safe refusal in place when the expense cannot post', async () => {
    const perform = await performAction();
    const data = new FormData();
    data.set('branchId', 'branch_1');
    data.set('action', 'post');
    data.set('transactionKind', 'EXPENSE');
    data.set('amount', '42');
    data.set('occurredAt', '2026-09-03');
    mocks.post.mockRejectedValueOnce(new Error('Synthetic duplicate reference detail'));

    await expect(perform(data, true)).resolves.toEqual({
      message: 'The finance action could not be completed. Review the fields and try again.',
    });
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });

  async function notice(fields: Record<string, string>) {
    const perform = await performAction();
    const data = new FormData();
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    const thrown = await perform(data).then(
      () => null,
      (error: unknown) => error as { digest?: string }
    );
    const url = String(thrown?.digest ?? '').split(';')[2] ?? '';
    const query = new URL(url, 'https://example.test').searchParams;
    return { notice: query.get('notice'), kind: query.get('kind') };
  }

  it('posts a newly entered date at noon on the Karachi clock', async () => {
    const makeContext = vi.mocked(createTRPCContext);
    const ordinary = makeContext.getMockImplementation()!;
    makeContext
      .mockImplementationOnce(ordinary)
      .mockImplementationOnce(
        async (...args) =>
          ({ ...(await ordinary(...args)), organization: { timezone: 'Asia/Karachi' } }) as never
      );
    await notice({
      branchId: 'branch_1',
      action: 'post',
      transactionKind: 'EXPENSE',
      reference: 'Test',
      amount: '1',
      occurredAt: '2026-11-02',
    });
    expect(mocks.post).toHaveBeenCalledWith(
      expect.objectContaining({ occurredAt: new Date('2026-11-02T07:00:00Z') })
    );
  });
  it('explains a refused posting amount and posts nothing', async () => {
    await expect(
      notice({
        branchId: 'branch_1',
        action: 'post',
        transactionKind: 'EXPENSE',
        reference: 'EXP-1',
        amount: '12.345',
        occurredAt: '2026-09-12',
      })
    ).resolves.toEqual({
      notice: 'Use at most 2 decimal places, for example 125.50.',
      kind: 'error',
    });
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it.each([
    ['18', '0.18'],
    ['7.5', '0.075'],
    ['0.0001', '0.000001'],
    ['0.0125', '0.000125'],
    ['0.5', '0.005'],
    ['100', '1'],
    ['0', '0'],
    ['  12 ', '0.12'],
  ])('saves a typed tax rate of %s%% as the fraction %s', async (typed, saved) => {
    await notice({
      branchId: 'branch_1',
      action: 'tax',
      priceMode: 'INCLUSIVE',
      rate: typed,
      profileName: 'Standard',
      effectiveFrom: '2026-09-12',
      approvalReference: 'APP-1',
      medicineHs: '3004',
      frontShopHs: '3304',
    });
    const [{ rules }] = mocks.publishTaxProfile.mock.calls[0];
    expect(rules.map((rule: { rate: string }) => rule.rate)).toEqual([saved, saved]);
  });

  it.each([
    ['0.00001', 'The tax rate can have at most 4 decimal places, for example 7.5 or 0.0001.'],
    ['100.5', 'The tax rate must be between 0 and 100 percent.'],
    ['101', 'The tax rate must be between 0 and 100 percent.'],
    ['-5', 'Enter the tax rate as a percentage, for example 18 or 7.5.'],
    ['1e-5', 'Enter the tax rate as a percentage, for example 18 or 7.5.'],
    ['', 'Enter the tax rate as a percentage, for example 18 or 7.5.'],
  ])(
    'refuses a typed tax rate of "%s" in plain words and publishes nothing',
    async (typed, message) => {
      await expect(
        notice({
          branchId: 'branch_1',
          action: 'tax',
          priceMode: 'INCLUSIVE',
          rate: typed,
          profileName: 'Standard',
          effectiveFrom: '2026-09-12',
          approvalReference: 'APP-1',
          medicineHs: '3004',
          frontShopHs: '3304',
        })
      ).resolves.toEqual({ notice: message, kind: 'error' });
      expect(mocks.publishTaxProfile).not.toHaveBeenCalled();
    }
  );

  it('posts a typed amount as exact paisa', async () => {
    await notice({
      branchId: 'branch_1',
      action: 'post',
      transactionKind: 'EXPENSE',
      reference: 'EXP-1',
      amount: '0.29',
      occurredAt: '2026-09-12',
    });
    expect(mocks.post).toHaveBeenCalledWith(expect.objectContaining({ amountMinor: 29 }));
  });

  it('explains a refused match amount and matches nothing', async () => {
    await expect(
      notice({
        branchId: 'branch_1',
        action: 'reconcile',
        statementLineId: 'line_1',
        transactionId: 'txn_1',
        amount: '1e3',
      })
    ).resolves.toEqual({
      notice: 'Enter an amount using digits and an optional decimal point, for example 125.50.',
      kind: 'error',
    });
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it('still adds a money-out bank statement line', async () => {
    await notice({
      branchId: 'branch_1',
      action: 'bank-line',
      statementRef: 'stmt_1',
      lineReference: 'line_1',
      bookedAt: '2026-09-12',
      amount: '-125.50',
      description: 'Card fee',
    });
    expect(mocks.importBankLine).toHaveBeenCalledWith(
      expect.objectContaining({ amountMinor: -12550 })
    );
  });
});

describe('Finance posting window on the organisation clock (DEV-722)', () => {
  it('defaults to the Karachi days at 00:30 local and passes the zone to every section', async () => {
    // 00:30 on 1 Aug in Karachi is 19:30 UTC on 31 Jul: the default window ends after 1 Aug.
    vi.setSystemTime(new Date('2026-07-31T19:30:00Z'));
    vi.mocked(createTRPCContext).mockImplementationOnce(
      async () =>
        ({
          session: { user: { role: 'ADMIN' } },
          entitlements: { organizationId: 'organization_1' },
          organization: { timezone: 'Asia/Karachi' },
          db: { pharmacyBranch: { findMany: mocks.branches } },
        }) as never
    );
    // One settlement candidate, so the settlement form (with its business date) renders.
    mocks.workspace.mockResolvedValue({
      mayManageAccounts: true,
      settlementCandidates: [
        {
          id: 'tender_1',
          type: 'CARD',
          provider: 'Bank',
          amountMinor: 1000,
          payerName: null,
          providerRef: 'REF-1',
          referenceSkipped: false,
          sale: { receiptNumber: 12 },
        },
      ],
      settlementBatches: [],
      transactions: [],
      bankLines: [],
      taxProfiles: [],
      periods: [],
    });
    const tree = await PharmacyFinancePage({ searchParams: Promise.resolve({}) });
    const statements = sectionProps(tree, FinancialStatements);
    const ledger = sectionProps(tree, LedgerReportsSection);
    const comparison = sectionProps(tree, MarginComparisonSection);
    expect({ from: statements.from, to: statements.to }).toEqual({
      from: '2026-07-02',
      to: '2026-08-02',
    });
    expect({ from: ledger.from, to: ledger.to }).toEqual({ from: '2026-07-02', to: '2026-08-02' });
    for (const props of [statements, ledger, comparison])
      expect(props.timeZone).toBe('Asia/Karachi');
    const posting = new Date('2026-07-31T19:30:00Z');
    const windows: { from: string; to: string }[] = [];
    const capture = async (window: { from: string; to: string }) => {
      windows.push(window);
      throw new Error('Fixture boundary captured');
    };
    mocks.financialStatements.mockImplementation(capture);
    mocks.grossMargin.mockImplementation(capture);
    await FinancialStatements(statements);
    await LedgerReportsSection(ledger);
    expect(windows.map(({ from, to }) => [from, to])).toEqual([
      ['2026-07-01T19:00:00Z', '2026-08-01T19:00:00Z'],
      ['2026-07-01T19:00:00.000Z', '2026-08-01T19:00:00.000Z'],
    ]);
    for (const window of windows)
      expect(posting >= new Date(window.from) && posting < new Date(window.to)).toBe(true);
    // The business and posting dates default to the Karachi today, not the UTC one (31 Jul).
    const defaults: Record<string, unknown> = {};
    const visit = (node: ReactNode) =>
      Children.forEach(node, (child) => {
        if (!isValidElement<{ children?: ReactNode; name?: string; defaultValue?: unknown }>(child))
          return;
        if (child.props.name === 'businessDate' || child.props.name === 'occurredAt')
          defaults[child.props.name] = child.props.defaultValue;
        visit(child.props.children);
      });
    visit(tree);
    expect(defaults).toEqual({ businessDate: '2026-08-01', occurredAt: '2026-08-01' });
  });
});

it('explains a finance refusal and who can grant access', async () => {
  mocks.workspace.mockRejectedValueOnce(
    new TRPCError({ code: 'FORBIDDEN', message: 'private detail' })
  );
  const html = renderToStaticMarkup(
    await PharmacyFinancePage({ searchParams: Promise.resolve({}) })
  );
  expect(html).toContain('Ask your workspace owner for finance access');
  expect(html).not.toContain('private detail');
  expect(html).not.toContain('Refresh the page');
});

it('explains view-only finance and disables posting', async () => {
  const workspace = await mocks.workspace();
  mocks.workspace.mockResolvedValue({ ...workspace, mayManageAccounts: false });
  const tree = await PharmacyFinancePage({ searchParams: Promise.resolve({}) });
  const markup = renderToStaticMarkup(sectionProps(tree, PageHeader).actions as ReactElement);
  expect(markup).toContain('Balance sheet');
  // Read the posting form directly: nested report components load independently.
  let postingButton: ReactElement | undefined;
  function visit(node: ReactNode) {
    Children.forEach(node, (child) => {
      if (!isValidElement<{ children?: ReactNode; disabled?: boolean }>(child)) return;
      if (child.props.children === 'Post transaction') postingButton = child;
      else visit(child.props.children);
    });
  }
  visit(tree);
  expect(postingButton).toBeDefined();
  expect(postingButton!.props).toMatchObject({ disabled: true });
});

describe('OW4b: a person who reaches no branch', () => {
  const emptyState = async () =>
    renderToStaticMarkup(await PharmacyFinancePage({ searchParams: Promise.resolve({}) }));

  it('is told to ask the owner for a branch when the organisation has active branches', async () => {
    reachMock.reaches = () => false;
    const html = await emptyState();
    expect(html).toContain('No branch assigned to you');
    expect(html).toContain('You are not assigned to any branch yet.');
    expect(html).toContain('Branches');
    expect(html).not.toContain('Create an active branch first');
  });

  it('keeps the create-a-branch message for an organisation with no active branch', async () => {
    mocks.branches.mockResolvedValue([]);
    const html = await emptyState();
    expect(html).toContain('Create an active branch first');
    expect(html).not.toContain('not assigned to any branch');
  });
});

it('DEV-1044 opens Finance valuation at the exact instant sent from Inventory', async () => {
  const instant = '2026-09-12T07:08:09.123Z';
  const page = await PharmacyFinancePage({
    searchParams: Promise.resolve({ branch: 'branch_2', ledgerInstant: instant }),
  });
  const view = await LedgerReportsSection(sectionProps(page, LedgerReportsSection));
  expect(renderToStaticMarkup(view)).toContain('id="stock-valuation"');
  expect(mocks.perpetualValuation).toHaveBeenCalledExactlyOnceWith({
    branchId: 'branch_2',
    at: instant,
  });
});
