import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LotSearch } from './lot-search';
import { MissingLotFields } from './missing-lot-fields';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  reset: vi.fn(),
  prepare: vi.fn(),
  replace: vi.fn(),
}));
vi.mock('@/lib/pharmacy/prepare-pack-photo', () => ({
  PHOTO_TYPES: ['image/jpeg'],
  preparedPhoto: mocks.prepare,
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    pharmacyInventory: {
      readStockLabel: { useMutation: () => ({ mutateAsync: mocks.read, reset: mocks.reset }) },
    },
  },
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  usePathname: () => '/pharmacy/inventory',
  useSearchParams: () => new URLSearchParams('branch=main&loc=shelf&page=3'),
}));
const fields = {
  batch: 'B-17',
  gtin: '01234567890128',
  priceMinor: 45000,
  expiry: '2029-11',
  serialPrinted: false,
  invalidGtin: false,
};
const photo = { contentType: 'image/jpeg', dataBase64: 'AA==' };
const mount = (branchId?: string) => (
  <LotSearch
    branchId={branchId}
    search=""
    locationId="shelf"
    locations={[{ id: 'shelf', name: 'Shelf' }]}
    inputClassName="control"
  />
);
const button = (name: string) => screen.getByRole('button', { name });
async function open() {
  fireEvent.click(button('Scan pack label'));
  await screen.findByRole('dialog');
  upload();
}
function upload() {
  fireEvent.change(screen.getByLabelText('Pack photo'), {
    target: { files: [new File(['label'], 'sample.jpg', { type: 'image/jpeg' })] },
  });
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.prepare.mockResolvedValue(photo);
  mocks.read.mockResolvedValue(fields);
});
afterEach(cleanup);

describe('Stock label review', () => {
  it('keeps ordinary search available without offering a scan when inventory access is absent', () => {
    render(mount());
    expect(screen.getByLabelText('Search lots')).toBeEnabled();
    expect(screen.queryByText('Scan pack label')).toBeNull();
  });

  it('shows editable results, checks GTIN and sends just the chosen term to the branch search', async () => {
    render(mount('main'));
    await open();
    const gtin = await screen.findByLabelText('GTIN');
    expect(gtin).toHaveValue(fields.gtin);
    expect(screen.getByLabelText('MRP per pack (PKR)')).toHaveValue('450.00');
    expect(screen.getByLabelText('Expiry')).toHaveValue('2029-11');
    expect(mocks.read).toHaveBeenCalledExactlyOnceWith({ branchId: 'main', photo });
    expect(mocks.replace).not.toHaveBeenCalled();
    fireEvent.change(gtin, { target: { value: '01234567890129' } });
    expect(button('Search by GTIN')).toBeDisabled();
    expect(gtin).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(gtin, { target: { value: '036000291452' } });
    fireEvent.click(button('Search by GTIN'));
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(
      '/pharmacy/inventory?branch=main&loc=shelf&q=036000291452'
    );
    expect(screen.getByLabelText('Search lots')).toHaveValue('036000291452');
  });

  it('clears stale results after an error and can retry the same file', async () => {
    render(mount('main'));
    await open();
    await screen.findByLabelText('GTIN');
    mocks.read.mockRejectedValueOnce(
      Object.assign(new Error('private diagnostics'), { data: { code: 'TOO_MANY_REQUESTS' } })
    );
    upload();
    expect(await screen.findByRole('alert')).toHaveTextContent(/Wait a minute/);
    expect(screen.queryByDisplayValue(fields.batch)).toBeNull();
    expect(screen.queryByText(/private diagnostics/)).toBeNull();
    upload();
    fireEvent.change(await screen.findByLabelText('Batch or lot'), { target: { value: 'A-009' } });
    fireEvent.click(button('Search by batch'));
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith(
      '/pharmacy/inventory?branch=main&loc=shelf&q=A-009'
    );
  });

  it('discards a late scan on a branch change', async () => {
    let release!: (result: typeof fields) => void;
    mocks.read.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      })
    );
    const page = render(mount('main'));
    await open();
    await waitFor(() => expect(mocks.read).toHaveBeenCalledOnce());
    page.rerender(mount('other'));
    release(fields);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it('protects previous entries and fills only after a pack check without submitting the form', async () => {
    const submit = vi.fn((event) => event.preventDefault());
    render(
      <form aria-label="Lot" onSubmit={submit}>
        <MissingLotFields
          branchId="main"
          medicineName="Test pack"
          batchNumber={null}
          printedExpiry={null}
        />
      </form>
    );
    const lot = within(screen.getByRole('form'));
    fireEvent.change(lot.getByLabelText('Batch number'), { target: { value: 'B-20' } });
    await open();
    expect(await screen.findByRole('alert')).toHaveTextContent(/differs from this lot/);
    expect(button('Fill missing fields')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Batch or lot'), { target: { value: 'B-20' } });
    expect(button('Fill missing fields')).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(button('Fill missing fields'));
    expect(lot.getByLabelText('Batch number')).toHaveValue('B-20');
    expect(lot.getByLabelText('Expiry as printed')).toHaveValue('2029-11');
    expect(submit).not.toHaveBeenCalled();
  });
});
