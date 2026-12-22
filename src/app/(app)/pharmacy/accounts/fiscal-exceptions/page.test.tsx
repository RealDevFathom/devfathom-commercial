import { cleanup, render, screen, within } from '@testing-library/react';
import { TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FiscalExceptionRegister } from '@/lib/pharmacy/accounts/fiscal-exceptions';

const mocks = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('./access', () => ({ loadFiscalExceptionRegister: mocks.load }));
vi.mock('./page-access', () => ({
  loadFiscalExceptionBranches: async () => [{ id: 'branch-1', name: 'Main' }],
}));
import Page from './page';
import Loading from './loading';
import ErrorState from './error';
import {
  fiscalExceptionDefaults,
  fiscalExceptionError,
  fiscalExceptionHref,
  fiscalExceptionQuery,
} from './query';

const query = { branchId: 'branch-1', from: '2026-07-01', to: '2026-09-30' };
function register(): FiscalExceptionRegister {
  return {
    organizationId: 'org-1',
    branch: { id: 'branch-1', name: 'Main' },
    filters: { ...query, to: '2026-10-01', page: 0, pageSize: 50 },
    configuredMode: 'OFF',
    timeZone: null,
    window: { from: '2026-07-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' },
    readAt: '2026-10-01T00:00:00.000Z',
    coverage: 'UNKNOWN',
    hasMoreAtRead: true,
    pageCapReached: false,
    nextPage: 1,
    rows: [
      {
        id: 'doc-1',
        localReference: 'LOCAL-001',
        kind: 'INVOICE',
        integratorMode: 'SANDBOX',
        status: 'QUEUED',
        attempts: 1,
        maxAttempts: 3,
        nextAttemptAt: null,
        createdAt: '2026-07-01T00:00:00.000Z',
        updatedAt: '2026-07-02T00:00:00.000Z',
      },
    ],
  };
}

// Returning the mock would register it as a Vitest cleanup callback.
beforeEach(() => {
  mocks.load.mockResolvedValue(register());
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('fiscal exception evidence page', () => {
  it('renders explicit configuration and recorded mode, bounded metadata and honest coverage', async () => {
    render(await Page({ searchParams: Promise.resolve(query) }));
    expect(screen.queryByRole('main')).not.toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 1, name: 'Fiscal exception evidence' })
    ).toBeVisible();
    expect(screen.getByText('Configured: OFF')).toBeVisible();
    expect(screen.getByText('SANDBOX')).toBeVisible();
    expect(screen.getByText(/Coverage unknown/)).toBeVisible();
    expect(screen.getByText(/Total unknown/)).toHaveTextContent('Page capped');
    expect(screen.getByText(/CSV downloads re-read/)).toBeVisible();
    expect(screen.getByLabelText('Created to')).toHaveValue(query.to);
    const region = screen.getByRole('region', { name: 'Fiscal exception documents' });
    expect(region).toHaveAttribute('tabindex', '0');
    region.focus();
    expect(region).toHaveFocus();
    expect(within(region).getByRole('rowheader')).toHaveTextContent('LOCAL-001');
    expect(within(region).getByText('1 / 3')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Download page CSV' })).toHaveAttribute(
      'href',
      fiscalExceptionHref(register().filters, true)
    );
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Next page' })).toHaveAttribute(
      'href',
      fiscalExceptionHref({ ...register().filters, page: 1 })
    );
    expect(screen.queryByRole('button', { name: /retry|send|dispatch/i })).not.toBeInTheDocument();
  });

  it('shows the shop-day window and recorded times on the organisation clock, with no UTC wording (DEV-722)', async () => {
    // 00:30 in Karachi on 1 Aug is 19:30 UTC on 31 Jul.
    mocks.load.mockResolvedValue({
      ...register(),
      timeZone: 'Asia/Karachi',
      readAt: '2026-07-31T19:30:00.000Z',
      filters: {
        branchId: 'branch-1',
        from: '2026-08-01',
        to: '2026-08-03',
        page: 0,
        pageSize: 50,
      },
      window: { from: '2026-07-31T19:00:00.000Z', to: '2026-08-02T19:00:00.000Z' },
      rows: [
        {
          ...register().rows[0]!,
          nextAttemptAt: '2026-07-31T19:30:00.000Z',
          createdAt: '2026-07-31T19:30:00.000Z',
          updatedAt: '2026-08-01T04:00:00.000Z',
        },
      ],
    });
    const window = { branchId: 'branch-1', from: '2026-08-01', to: '2026-08-02' };
    const { container } = render(await Page({ searchParams: Promise.resolve(window) }));
    // The reader receives the next calendar label as the exclusive Karachi boundary.
    expect(mocks.load).toHaveBeenCalledWith({
      ...window,
      to: '2026-08-03',
      page: undefined,
      pageSize: undefined,
    });
    const region = screen.getByRole('region', { name: 'Fiscal exception documents' });
    expect(within(region).getAllByText('1 Aug 2026, 12:30 AM PKT')).toHaveLength(2);
    expect(within(region).getByText('1 Aug 2026, 9:00 AM PKT').closest('time')).toHaveAttribute(
      'dateTime',
      '2026-08-01T04:00:00.000Z'
    );
    expect(screen.getByText(/Read started/)).toHaveTextContent(
      'Read started 1 Aug 2026, 12:30 AM PKT. Created from 2026-08-01 through 2026-08-02.'
    );
    expect(screen.getByText(/Days run midnight to midnight, PKT time\./)).toBeVisible();
    expect(screen.getByLabelText('Created from')).toHaveValue('2026-08-01');
    expect(screen.getByLabelText('Created to')).toHaveValue('2026-08-02');
    expect(container.textContent).not.toMatch(/\bUTC\b/);
  });

  it('fills the form with the default window the reader used when no dates were typed', async () => {
    mocks.load.mockResolvedValue({
      ...register(),
      filters: {
        branchId: 'branch-1',
        from: '2026-07-26',
        to: '2026-08-02',
        page: 0,
        pageSize: 50,
      },
    });
    render(await Page({ searchParams: Promise.resolve({ branchId: 'branch-1' }) }));
    expect(mocks.load).toHaveBeenCalledWith({
      branchId: 'branch-1',
      from: undefined,
      to: undefined,
      page: undefined,
      pageSize: undefined,
    });
    expect(screen.getByLabelText('Created from')).toHaveValue('2026-07-26');
    expect(screen.getByLabelText('Created to')).toHaveValue('2026-08-01');
  });

  it('keeps empty evidence unknown and offers filter guidance', async () => {
    mocks.load.mockResolvedValue({ ...register(), rows: [], hasMoreAtRead: false, nextPage: null });
    render(await Page({ searchParams: Promise.resolve(query) }));
    expect(screen.getByText(/No matching current exceptions/)).toHaveTextContent(
      'Missing evidence is unknown'
    );
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Download page CSV' })).toBeVisible();
  });

  it('stops navigation at the cap and asks for a narrower window', async () => {
    mocks.load.mockResolvedValue({
      ...register(),
      filters: { ...register().filters, page: 19 },
      pageCapReached: true,
      nextPage: null,
    });
    render(await Page({ searchParams: Promise.resolve({ ...query, page: '19' }) }));
    expect(screen.getByText(/Pagination cap reached/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Previous page' })).toHaveAttribute(
      'href',
      fiscalExceptionHref({ ...register().filters, page: 18 })
    );
  });

  it.each(['FORBIDDEN', 'UNAUTHORIZED', 'BAD_REQUEST', 'INTERNAL_SERVER_ERROR'] as const)(
    'handles %s without rendering raw errors or an export link',
    async (code) => {
      mocks.load.mockRejectedValue(
        new TRPCError({ code, message: 'secret SQL and provider payload' })
      );
      render(await Page({ searchParams: Promise.resolve(query) }));
      expect(screen.getByRole('alert')).toBeVisible();
      expect(screen.queryByText(/secret SQL/)).not.toBeInTheDocument();
      expect(screen.queryByRole('link', { name: 'Download page CSV' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Download page CSV' })).toBeDisabled();
      const branch = screen.getByRole('combobox', { name: 'Branch' });
      expect(new FormData(branch.closest('form')!).get('branchId')).toBe(query.branchId);
      expect(screen.queryByRole('main')).not.toBeInTheDocument();
    }
  );

  it.each(['organizationId', '__proto__', 'constructor', 'toString'])(
    'rejects unsupported URL key %s with a safe error and no read or export',
    async (key) => {
      render(await Page({ searchParams: Promise.resolve({ ...query, [key]: 'foreign' }) }));
      expect(mocks.load).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent('Choose a branch');
      expect(screen.queryByRole('link', { name: 'Download page CSV' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Download page CSV' })).toBeDisabled();
      const branch = screen.getByRole('combobox', { name: 'Branch' });
      expect(new FormData(branch.closest('form')!).get('branchId')).toBe(query.branchId);
    }
  );

  it('provides loading and recoverable error states', () => {
    const loading = render(<Loading />);
    expect(screen.getByRole('status', { name: 'Loading fiscal exception evidence' })).toBeVisible();
    loading.unmount();
    render(<ErrorState reset={vi.fn()} />);
    expect(screen.queryByRole('main')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  });
});

describe('local URL interpretation', () => {
  it.each(['tenantId', '__proto__', 'constructor', 'toString'])(
    'rejects unknown URL key %s',
    (key) => {
      expect(() => fiscalExceptionQuery({ ...query, [key]: 'foreign' })).toThrow(
        expect.objectContaining({
          code: 'BAD_REQUEST',
        })
      );
    }
  );

  it('preserves duplicates and malformed fields for strict reader rejection', () => {
    expect(fiscalExceptionQuery({ ...query, page: ['1', '2'] })).toMatchObject({
      page: NaN,
    });
    expect(fiscalExceptionQuery({ ...query, branchId: ['one', 'two'] }).branchId).toEqual([
      'one',
      'two',
    ]);
    expect(fiscalExceptionQuery({ ...query, pageSize: '1e2' }).pageSize).toBeNaN();
    expect(fiscalExceptionQuery({ ...query, page: '' }).page).toBeNaN();
  });

  it('leaves missing dates for the organisation default and keeps typed dates as typed', () => {
    expect(fiscalExceptionQuery({ branchId: 'b' })).toMatchObject({
      from: undefined,
      to: undefined,
    });
    expect(
      fiscalExceptionQuery({ branchId: 'b', from: '2026-08-01', to: '2026-08-02' })
    ).toMatchObject({ from: '2026-08-01', to: '2026-08-02' });
  });

  it.each([
    // 19:30 UTC on 31 Jul is 00:30 on 1 Aug in Karachi: the shop's today is already 1 Aug.
    ['2026-07-31T19:30:00Z', 'Asia/Karachi', '2026-07-26', '2026-08-02'],
    // 18:59 UTC on 31 Jul is 23:59 on 31 Jul in Karachi: still 31 Jul.
    ['2026-07-31T18:59:00Z', 'Asia/Karachi', '2026-07-25', '2026-08-01'],
    // A UTC organisation keeps the UTC today, exactly as before.
    ['2026-07-31T19:30:00Z', null, '2026-07-25', '2026-08-01'],
  ] as const)("defaults to the shop's last seven days at %s in %s", (at, zone, from, to) => {
    const now = new Date(at);
    expect(fiscalExceptionDefaults({ branchId: 'b' }, zone, now)).toEqual({
      branchId: 'b',
      from,
      to,
    });
    expect(
      fiscalExceptionDefaults({ branchId: 'b', from: '2026-01-01', to: '2026-01-02' }, zone, now)
    ).toEqual({ branchId: 'b', from: '2026-01-01', to: '2026-01-02' });
  });

  it('explains a refused window in plain words', () => {
    const message = fiscalExceptionError(new TRPCError({ code: 'BAD_REQUEST' }));
    expect(message).toContain('real calendar dates');
    expect(message).toContain('including the end date');
    expect(message).not.toMatch(/\bUTC\b|exclusive/);
  });
});
