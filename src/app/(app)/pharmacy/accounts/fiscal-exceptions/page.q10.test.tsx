import { cleanup, render, screen } from '@testing-library/react';
import { TRPCError } from '@trpc/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ read: vi.fn(), branches: vi.fn() }));
vi.mock('./access', () => ({ loadFiscalExceptionRegister: mocks.read }));
vi.mock('./page-access', () => ({ loadFiscalExceptionBranches: mocks.branches }));
import Page from './page';

beforeEach(() => {
  mocks.branches.mockResolvedValue([{ id: 'main', name: 'Main dispensary' }]);
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('Q10 fiscal evidence picker', () => {
  it('offers branch names, submits ids and explains a branch refusal without offering an export', async () => {
    mocks.read.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your active report scope.' })
    );
    render(await Page({ searchParams: Promise.resolve({ branchId: 'Old dispensary' }) }));

    const picker = screen.getByRole('combobox', { name: 'Branch' });
    expect(picker).toHaveAttribute('aria-invalid', 'true');
    expect(picker).toHaveAccessibleDescription(/Choose one of your branches/);
    expect(screen.getByRole('alert')).toHaveTextContent('Choose one of your branches');
    expect(screen.queryByText(/Access denied/)).not.toBeInTheDocument();
    const form = picker.closest('form')!;
    const select = form.elements.namedItem('branchId') as HTMLSelectElement;
    expect([...select.options].map(({ value, text }) => [value, text])).toEqual([
      ['', 'Choose a branch'],
      ['main', 'Main dispensary'],
    ]);
    expect(new FormData(form).get('branchId')).toBe('');
    expect(screen.queryByRole('link', { name: 'Download page CSV' })).not.toBeInTheDocument();
  });

  it('keeps genuine access refusals distinct from a wrong branch and still attempts the audited read', async () => {
    const forbidden = new TRPCError({ code: 'FORBIDDEN' });
    mocks.branches.mockRejectedValue(forbidden);
    mocks.read.mockRejectedValue(forbidden);
    render(await Page({ searchParams: Promise.resolve({ branchId: 'main' }) }));

    expect(mocks.read).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert')).toHaveTextContent('Access denied');
    expect(screen.queryByText('Main dispensary')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply evidence window' })).toBeDisabled();
    expect(screen.queryByRole('link', { name: 'Download page CSV' })).not.toBeInTheDocument();
  });

  it('passes a one-day inclusive selection as one complete day to the reader', async () => {
    mocks.read.mockResolvedValue(null);
    render(
      await Page({
        searchParams: Promise.resolve({ branchId: 'main', from: '2026-11-30', to: '2026-11-30' }),
      })
    );
    expect(mocks.read).toHaveBeenCalledWith({
      branchId: 'main',
      from: '2026-11-30',
      to: '2026-12-01',
      page: undefined,
      pageSize: undefined,
    });
    expect(screen.getByLabelText('Created to')).toHaveValue('2026-11-30');
  });
});
