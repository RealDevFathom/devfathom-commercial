import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShopRequests } from './shop-queue';

const mocks = vi.hoisted(() => ({
  queue: vi.fn(),
  decide: vi.fn(),
  refresh: vi.fn(),
  image: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock('@/components/entitlements-provider', () => ({ useWorkspaceTimeZone: () => 'UTC' }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({
      pharmacyOrdering: {
        staffQueue: { invalidate: mocks.invalidate },
        catalog: { invalidate: mocks.invalidate },
      },
    }),
    pharmacyOrdering: {
      shopQueue: {
        useQuery: (input: unknown) => ({ ...mocks.queue(input), refetch: mocks.refresh }),
      },
      shopDecide: { useMutation: () => ({ mutateAsync: mocks.decide }) },
      shopPrescription: { useQuery: mocks.image },
    },
  },
}));

const request = {
  id: 'request',
  customer: { displayName: 'Synthetic', phoneLast4: '1234' },
  fulfillment: 'DELIVER',
  addressLine: 'Example street',
  city: 'Lahore',
  deliveryInstructions: 'Side entrance',
  totalMinor: 500,
  prescriptionNeeded: true,
  createdAt: new Date('2026-01-01T12:00:00Z'),
  lines: [
    {
      productName: 'Test pack',
      presentation: '5mg tablet',
      packLabel: 'STRIP',
      unitsPerPack: 10,
      quantity: 1,
      prescriptionNeeded: true,
      unitPriceMinor: 500,
    },
  ],
};
const renderQueue = () => render(<ShopRequests branchId="main" currency="PKR" />);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.queue.mockReturnValue({ data: { requests: [request], canReview: true } });
  mocks.image.mockReturnValue({
    data: { contentType: 'image/png', dataBase64: 'AA==', sha256: 'reviewed-hash' },
  });
});
afterEach(cleanup);
describe('#2429 staff shop requests', () => {
  function renderOtc() {
    const otc = {
      ...request,
      prescriptionNeeded: false,
      lines: request.lines.map((line) => ({ ...line, prescriptionNeeded: false })),
    };
    mocks.queue.mockReturnValue({ data: { requests: [otc], canReview: false } });
    renderQueue();
  }
  it('requires a short reason to accept a shop order without a prescription', async () => {
    renderOtc();
    const accept = screen.getByRole('button', { name: 'Accept and reserve' });
    const field = screen.getByRole('textbox', {
      name: /Reason for accepting without a prescription/,
    });
    expect(field).toBeRequired();
    expect(field).toHaveAttribute('maxlength', '160');
    fireEvent.change(field, { target: { value: '   ' } });
    expect(accept).toBeDisabled();
    fireEvent.change(field, { target: { value: '  صرف عام ادویات  ' } });
    fireEvent.click(accept);
    await waitFor(() =>
      expect(mocks.decide).toHaveBeenCalledExactlyOnceWith({
        branchId: 'main',
        requestId: 'request',
        decision: 'ACCEPT',
        missingPrescriptionReason: 'صرف عام ادویات',
      })
    );
    expect(mocks.image).not.toHaveBeenCalled();
  });
  it('declines without sending the draft reason', () => {
    renderOtc();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm decline' }));
    expect(mocks.decide).toHaveBeenCalledExactlyOnceWith({
      branchId: 'main',
      requestId: 'request',
      decision: 'REJECT',
    });
  });
  it('hides the prescription and decision controls from branch staff without dispensing access', () => {
    mocks.queue.mockReturnValue({ data: { requests: [request], canReview: false } });
    renderQueue();
    expect(screen.getByText(/Only a branch pharmacist/)).toBeVisible();
    expect(screen.getByText(/Test pack · 5mg tablet · STRIP/)).toBeVisible();
    expect(screen.getByText('Side entrance')).toBeVisible();
    expect(mocks.image).not.toHaveBeenCalled();
    expect(screen.queryByText('Decline')).toBeNull();
  });
  it('provides no approval until the pharmacist loads and checks the exact image', async () => {
    renderQueue();
    expect(screen.queryByRole('textbox')).toBeNull();
    const accept = screen.getByRole('button', { name: 'Approve and reserve' });
    expect(accept).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'View private prescription' }));
    expect(mocks.image).toHaveBeenLastCalledWith(
      { branchId: 'main', requestId: 'request' },
      expect.objectContaining({ enabled: true, gcTime: 0 })
    );
    const confirm = screen.getByRole('checkbox');
    expect(confirm).toBeDisabled();
    const image = screen.getByRole('img');
    Object.defineProperty(image, 'decode', { value: () => Promise.resolve() });
    fireEvent.load(image);
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    fireEvent.click(accept);
    await waitFor(() =>
      expect(mocks.decide).toHaveBeenCalledWith({
        branchId: 'main',
        requestId: 'request',
        decision: 'ACCEPT',
        reviewedImage: 'reviewed-hash',
      })
    );
    expect(mocks.invalidate).toHaveBeenCalledWith({ branchId: 'main' });
  });
  it('requires confirmation to decline, with a way back', () => {
    renderQueue();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    expect(mocks.decide).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm decline' }));
    expect(mocks.decide).toHaveBeenCalledExactlyOnceWith({
      branchId: 'main',
      requestId: 'request',
      decision: 'REJECT',
    });
  });
});
