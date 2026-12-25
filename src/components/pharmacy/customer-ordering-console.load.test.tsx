import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PharmacyCustomerOrderingConsole } from './customer-ordering-console';

const refetch = vi.fn();
const mocks = vi.hoisted(() => ({
  branches: {} as Record<string, unknown>,
  catalog: {} as Record<string, unknown>,
  mine: {} as Record<string, unknown>,
  staffQueue: {} as Record<string, unknown>,
  catalogArgs: vi.fn(),
}));
vi.mock('@/lib/trpc', () => {
  const mutation = { useMutation: () => ({ isPending: false, mutateAsync: vi.fn() }) };
  return {
    trpc: {
      useUtils: () => ({ pharmacyOrdering: {} }),
      pharmacyOrdering: {
        branches: { useQuery: () => mocks.branches },
        catalog: {
          useQuery: (args: unknown) => {
            mocks.catalogArgs(args);
            return mocks.catalog;
          },
        },
        mine: { useQuery: () => mocks.mine },
        shopQueue: { useQuery: () => ({ data: { requests: [], canReview: false } }) },
        staffQueue: { useQuery: () => mocks.staffQueue },
        customers: { useQuery: () => ({ data: [] }) },
        runners: { useQuery: () => ({ data: [] }) },
        place: mutation,
        cancelMine: mutation,
        transition: mutation,
        startCheckout: mutation,
        complete: mutation,
      },
    },
  };
});
vi.mock('@/components/entitlements-provider', () => ({ useWorkspaceTimeZone: () => 'UTC' }));
vi.mock('./delivery-evidence-form', () => ({ DeliveryEvidenceForm: () => null }));

const idle = { refetch, isLoading: false, isError: false, isSuccess: false };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.branches = {
    ...idle,
    isSuccess: true,
    data: {
      currency: 'PKR',
      customer: null,
      branches: [{ id: 'branch-b', name: 'Second', city: 'Lahore' }],
    },
  };
  mocks.catalog = { ...idle, isSuccess: true, data: [] };
  mocks.mine = { ...idle, isSuccess: true, data: [] };
  mocks.staffQueue = { ...idle, isError: true, error: { data: { code: 'FORBIDDEN' } } };
});
afterEach(cleanup);

describe('customer orders loading and wording', () => {
  it('opens on the first branch the server offered', () => {
    render(<PharmacyCustomerOrderingConsole />);
    expect(mocks.catalogArgs).toHaveBeenCalledWith({ branchId: 'branch-b', search: '' });
  });
  it('says the branches could not be loaded and offers Try again', () => {
    mocks.branches = { ...idle, isError: true, error: { message: 'x' } };
    render(<PharmacyCustomerOrderingConsole />);
    expect(screen.getByText(/The branches could not be loaded. Nothing was changed/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalled();
  });
  it('says the orders could not be loaded when a customer’s own list fails', () => {
    mocks.mine = { ...idle, isError: true, error: { message: 'x' } };
    render(<PharmacyCustomerOrderingConsole />);
    expect(screen.getByText(/The orders could not be loaded. Nothing was changed/)).toBeVisible();
    expect(screen.queryByText('You have not placed an order yet.')).toBeNull();
  });
  it('keeps the staff heading and says so when the staff queue fails to load', () => {
    mocks.staffQueue = {
      ...idle,
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
    };
    render(<PharmacyCustomerOrderingConsole />);
    expect(screen.getByRole('heading', { name: 'Branch fulfilment queue' })).toBeVisible();
    expect(screen.getByText(/The orders could not be loaded. Nothing was changed/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalled();
  });
  it('writes one pack as "1 pack"', () => {
    mocks.catalog = {
      ...idle,
      isSuccess: true,
      data: [
        {
          medicineId: 'm',
          presentationId: 'p',
          packLevelId: 'l',
          productName: 'Panadol',
          brandName: null,
          presentation: 'Tablet',
          packLabel: 'Box',
          unitsPerPack: 1,
          unitPriceMinor: 1000,
          availablePacks: 1,
        },
      ],
    };
    render(<PharmacyCustomerOrderingConsole />);
    expect(screen.getByText('1 pack')).toBeVisible();
    expect(screen.queryByText('1 packs')).toBeNull();
    expect(screen.getByText(/1 unit per pack/)).toBeVisible();
  });
});
