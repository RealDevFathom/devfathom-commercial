import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { StoreSettings } from './store-settings';

type Props = ComponentProps<typeof StoreSettings>;
function setup(overrides: Partial<Props> = {}) {
  const props: Props = {
    initial: {
      shopKey: '00000000-0000-4000-8000-000000000001',
      revision: 4,
      enabled: false,
      shopName: '',
      branchIds: ['one'],
      branches: [{ id: 'one', name: 'Market' }],
      hiddenFamilies: [],
      hidden: [],
    },
    pharmacyName: 'Market Pharmacy',
    address: 'https://market.example.com/shop/00000000-0000-4000-8000-000000000001',
    demo: false,
    onboarding: false,
    phoneReady: true,
    uploadsReady: true,
    families: [{ value: 'DEVICE', label: 'Devices' }],
    saveAction: vi.fn<Props['saveAction']>().mockResolvedValue({ saved: true, revision: 5 }),
    searchAction: vi.fn<Props['searchAction']>().mockResolvedValue([]),
    ...overrides,
  };
  render(<StoreSettings {...props} />);
  return props;
}
const button = (name: string) => screen.getByRole('button', { name });

it('requires confirmation, cancels it on edits, and uses the returned revision when taking the store offline', async () => {
  const { saveAction } = setup({
    saveAction: vi
      .fn<Props['saveAction']>()
      .mockResolvedValueOnce({ saved: true, revision: 5 })
      .mockResolvedValueOnce({ saved: true, revision: 6 })
      .mockResolvedValueOnce({ saved: true, revision: 7 }),
  });
  fireEvent.click(button('Publish store'));
  expect(saveAction).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Store name'), { target: { value: 'New store' } });
  expect(screen.queryByText('Confirm publication')).toBeNull();
  fireEvent.click(button('Publish store'));
  fireEvent.click(button('Confirm publication'));
  await screen.findByText('Store published. Customers can now place orders.');
  expect(saveAction).toHaveBeenCalledWith(
    expect.objectContaining({
      enabled: true,
      confirmPublish: true,
      revision: 4,
      shopName: 'New store',
    })
  );
  fireEvent.change(screen.getByLabelText('Store name'), { target: { value: 'Unsaved draft' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Market' }));
  fireEvent.click(button('Take offline'));
  fireEvent.click(button('Confirm offline'));
  await screen.findByText('Store taken offline.');
  expect(saveAction).toHaveBeenLastCalledWith({
    shopKey: '00000000-0000-4000-8000-000000000001',
    enabled: false,
    takeOffline: true,
    revision: 5,
  });
  expect(screen.getByDisplayValue('Unsaved draft')).toBeDefined();
  expect(screen.getByText(/Unsaved changes/)).toBeDefined();
  expect(screen.getByRole('link', { name: 'Preview saved store' })).toBeDefined();
  fireEvent.click(button('Save privately'));
  await screen.findByText('Private settings saved.');
  expect(saveAction).toHaveBeenLastCalledWith(
    expect.objectContaining({
      branchIds: [],
      shopName: 'Unsaved draft',
      enabled: false,
      revision: 6,
    })
  );
});

it('retains a hidden product from a later results page after a save fails', async () => {
  const items = Array.from({ length: 14 }, (_, n) => ({
    id: 'id-' + n,
    productName: 'Balm ' + n,
    brandName: 'Daily',
    manufacturer: 'Example',
  }));
  const { saveAction, searchAction } = setup({
    searchAction: vi
      .fn<Props['searchAction']>()
      .mockResolvedValueOnce(items.slice(0, 13))
      .mockResolvedValueOnce(items.slice(12)),
    saveAction: vi
      .fn<Props['saveAction']>()
      .mockResolvedValue({ saved: false, message: 'Reload settings.' }),
  });
  const input = screen.getByLabelText('Find a medicine or brand to hide');
  fireEvent.change(input, { target: { value: 'ba' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Next products' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Hide Balm 13' }));
  expect(searchAction).toHaveBeenLastCalledWith(expect.any(String), 'ba', 2);
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.click(button('Save privately'));
  await screen.findByText('Reload settings.');
  expect(saveAction).toHaveBeenCalledWith(
    expect.objectContaining({ hiddenMedicineIds: ['id-13'], enabled: false })
  );
  expect(button('Show Balm 13')).toBeDefined();
});

it.each([{ demo: true }, { onboarding: true }, { address: null }])(
  'blocks publication when unavailable %o',
  (options) => {
    const { saveAction } = setup(options);
    fireEvent.click(button('Publish store'));
    expect(screen.queryByText('Confirm publication')).toBeNull();
    expect(saveAction).not.toHaveBeenCalled();
  }
);

it('distinguishes publishing the catalogue from connecting checkout services', () => {
  setup({ phoneReady: false, uploadsReady: false });
  expect(screen.getByText(/checkout needs WhatsApp sign-in/)).toBeVisible();
  expect(screen.getByText(/Prescription orders need private file storage/)).toBeVisible();
});
