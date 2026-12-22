import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WarehouseWorkspace } from './workspace';

const api = vi.hoisted(() => ({
  sites: vi.fn(),
  setup: vi.fn(),
  overview: vi.fn(),
  quality: vi.fn(),
  outbound: vi.fn(),
  requests: vi.fn(),
}));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { role: 'EMPLOYEE' } } }),
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    pharmacyWarehouse: {
      sites: { useQuery: api.sites },
      setup: { useQuery: api.setup },
      overview: { useQuery: api.overview },
      quality: { useQuery: api.quality },
      outbound: { useQuery: api.outbound },
      requestQueue: { useQuery: api.requests },
      reviewQuality: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      searchMedicines: { useQuery: () => ({}) },
      proposeProductTemperatures: { useMutation: () => ({ mutateAsync: vi.fn() }) },
    },
    pharmacyMedicine: {
      catalogueQueueAccess: { useQuery: () => ({ data: { canDecide: false } }) },
    },
    useUtils: () => ({}),
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const disposal = {
  id: 'hold',
  productName: 'Cold medicine',
  quantityUnits: 10,
  remainingDisposalUnits: 6,
  status: 'DISPOSE',
  binCode: 'FR',
  batchNumber: '007',
  reason: 'Excursion',
};

it('opens only assigned quality work and never reads operational queues for a safety-only reviewer', () => {
  api.sites.mockReturnValue({
    data: [{ id: 'assigned', name: 'Assigned branch', accessMode: 'quality' }],
  });
  api.quality.mockReturnValue({ data: [disposal] });
  render(<WarehouseWorkspace initialBranchId="not-assigned" />);
  expect(api.quality).toHaveBeenCalledWith({ branchId: 'assigned' });
  expect(screen.getByRole('heading', { name: 'Quality review queue' })).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Labelled product temperatures' })).toBeVisible();
  expect(screen.queryByRole('navigation', { name: 'Warehouse workflows' })).not.toBeInTheDocument();
  expect(
    screen.queryByRole('link', { name: /write-off|supplier returns/i })
  ).not.toBeInTheDocument();
  expect(api.setup).not.toHaveBeenCalled();
  expect(api.overview).not.toHaveBeenCalled();
  expect(api.outbound).not.toHaveBeenCalled();
  expect(api.requests).not.toHaveBeenCalled();
});

it('keeps warehouse workflow navigation for an inventory operator and owner configuration when granted', () => {
  api.sites.mockReturnValue({
    data: [{ id: 'central', name: 'Central', warehouseEnabled: true, accessMode: 'inventory' }],
  });
  api.setup.mockReturnValue({ data: { enabled: true, canReview: true, canConfigure: true } });
  api.overview.mockReturnValue({ data: undefined });
  render(<WarehouseWorkspace />);
  expect(api.setup).toHaveBeenCalledWith({ branchId: 'central' });
  expect(api.overview).toHaveBeenCalledWith({ branchId: 'central' });
  expect(screen.getByRole('navigation', { name: 'Warehouse workflows' })).toBeVisible();
  for (const label of ['Overview', 'Requests', 'Pick and pack', 'Arrivals', 'Quality', 'Setup']) {
    expect(screen.getByRole('button', { name: label })).toBeVisible();
  }
});

it.each([6, 0])(
  'offers inventory operators a witnessed write-off only while units remain (%i of 10)',
  (remainingDisposalUnits) => {
    api.sites.mockReturnValue({
      data: [{ id: 'branch', name: 'Branch', accessMode: 'inventory' }],
    });
    api.setup.mockReturnValue({ data: { canReview: false } });
    api.overview.mockReturnValue({ data: undefined });
    api.quality.mockReturnValue({ data: [{ ...disposal, remainingDisposalUnits }] });
    render(<WarehouseWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Quality' }));

    expect(screen.getByRole('heading', { name: /Cold medicine · 10 units/ })).toBeVisible();
    const link = screen.queryByRole('link', { name: /witnessed write-off/i });
    if (remainingDisposalUnits) {
      expect(link).toHaveAttribute('href', '/pharmacy/inventory?branch=branch');
      expect(screen.getByText('6 units remaining for witnessed write-off')).toBeVisible();
    } else {
      expect(link).not.toBeInTheDocument();
      expect(screen.getByText('No units remaining for witnessed write-off')).toBeVisible();
    }
  }
);

it.each([true, false])(
  'opens approved holds in the supplier return picker only with return access (%s)',
  (canSupplierReturn) => {
    api.sites.mockReturnValue({
      data: [{ id: 'branch', name: 'Branch', accessMode: 'inventory' }],
    });
    api.setup.mockReturnValue({ data: { canReview: false, canSupplierReturn } });
    api.overview.mockReturnValue({ data: undefined });
    api.quality.mockReturnValue({
      data: [
        {
          id: 'review',
          inventoryLotId: 'held lot',
          stockLocationId: 'held/bin',
          productName: 'Held stock',
          quantityUnits: 7,
          status: 'RETURN',
          binCode: 'Q',
          reason: 'Approved',
        },
      ],
    });
    render(<WarehouseWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Quality' }));
    const link = screen.queryByRole('link', { name: 'Open branch supplier returns' });
    if (canSupplierReturn) {
      expect(link).toHaveAttribute(
        'href',
        '/pharmacy/purchasing/returns?branch=branch&lot=held+lot&bin=held%2Fbin#draft-return'
      );
    } else {
      expect(link).toBeNull();
    }
  }
);
