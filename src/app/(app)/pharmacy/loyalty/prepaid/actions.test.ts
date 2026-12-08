import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';

const mocks = vi.hoisted(() => ({
  move: vi.fn(),
  save: vi.fn(),
  setPin: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: vi.fn().mockResolvedValue({}) }));
vi.mock('../prepaid-router', () => ({
  pharmacyPrepaidRouter: {
    createCaller: () => ({ move: mocks.move, save: mocks.save, setPin: mocks.setPin }),
  },
}));

import { recordPrepaid, savePrepaid, setCustomerPrepaidPin } from './actions';
import { PrepaidReferenceUsedError } from '@/lib/pharmacy/prepaid-tiers';

const idle = { status: 'idle' as const, message: '' };
const paymentForm = (fields: Record<string, string | undefined>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries({
    branchId: 'branch-a',
    customerId: 'customer-a',
    deviceId: 'counter-a',
    amount: '25.00',
    idempotencyKey: 'draft-reference-1',
    customerPin: '4821',
    ...fields,
  }))
    if (value !== undefined) data.set(key, value);
  return data;
};
const settingsForm = (expectedVersion: string | undefined) => {
  const data = new FormData();
  data.set(
    'tiers',
    JSON.stringify([{ name: 'Bronze', upfrontMinor: 10000, discountBasisPoints: 200 }])
  );
  data.set('refundable', 'on');
  if (expectedVersion !== undefined) data.set('expectedVersion', expectedVersion);
  return data;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.move.mockResolvedValue({
    id: 'entry-a',
    amountMinor: 2500,
    balanceAfterMinor: 2500,
    refundable: true,
    tierAfter: null,
    createdAt: new Date('2026-12-01T09:00:00.000Z'),
  });
  mocks.save.mockResolvedValue({ id: 'version-a', version: 1 });
});

describe('R3.2 prepaid movement kind', () => {
  it.each([undefined, '', 'payment', 'SPEND', 'RESTORE', 'REFUND '])(
    'refuses a missing or unknown kind (%j) without recording anything',
    async (kind) => {
      await expect(recordPrepaid(idle, paymentForm({ kind }))).resolves.toEqual({
        status: 'error',
        message: 'Choose whether this is an upfront payment or a refund. Nothing was recorded.',
      });
      expect(mocks.move).not.toHaveBeenCalled();
    }
  );

  it('records a payment with the customer’s new PIN and a refund without one', async () => {
    await recordPrepaid(idle, paymentForm({ kind: 'PAYMENT', expectedPinVersion: '2' }));
    expect(mocks.move).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'PAYMENT',
        amountMinor: 2500,
        customerPin: '4821',
        expectedPinVersion: 2,
      })
    );
    // R3.9: a new PIN without the form's PIN version is never read as the first version.
    await recordPrepaid(idle, paymentForm({ kind: 'PAYMENT' }));
    expect(mocks.move).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedPinVersion: -1 })
    );
    // No new PIN, no PIN version.
    await recordPrepaid(
      idle,
      paymentForm({ kind: 'PAYMENT', customerPin: undefined, expectedPinVersion: '2' })
    );
    expect(mocks.move).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ expectedPinVersion: expect.anything() })
    );
    const refund = await recordPrepaid(idle, paymentForm({ kind: 'REFUND', pin: '1234' }));
    expect(mocks.move).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ customerPin: expect.anything() })
    );
    expect(mocks.move).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'REFUND', pin: '1234' })
    );
    expect(refund.message).toBe('Refund recorded. Print the receipt for the customer.');
  });

  it('says a reused reference WAS recorded, and lets the owner start another payment', async () => {
    const first = new PrepaidReferenceUsedError({
      kind: 'PAYMENT',
      amountMinor: 10000,
      createdAt: new Date('2026-12-01T09:00:00.000Z'),
    });
    mocks.move.mockRejectedValue(
      new TRPCError({ code: 'BAD_REQUEST', message: first.message, cause: first })
    );
    await expect(recordPrepaid(idle, paymentForm({ kind: 'PAYMENT' }))).resolves.toEqual({
      status: 'error',
      message: first.message,
      alreadyRecorded: true,
    });
  });

  it('shows the drawer-cash refusal to the owner', async () => {
    mocks.move.mockRejectedValue(
      new TRPCError({ code: 'BAD_REQUEST', message: 'The drawer does not hold enough cash.' })
    );
    await expect(
      recordPrepaid(idle, paymentForm({ kind: 'REFUND', pin: '1234' }))
    ).resolves.toEqual({ status: 'error', message: 'The drawer does not hold enough cash.' });
  });
});

describe('R3.6 settings version', () => {
  it('sends the version the form was opened on and returns the version it created', async () => {
    mocks.save.mockResolvedValue({ id: 'version-b', version: 5 });
    await expect(savePrepaid(idle, settingsForm('4'))).resolves.toMatchObject({
      status: 'saved',
      version: 5,
    });
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: 4 }));
  });

  it('never reads a missing version as "no settings yet"', async () => {
    await savePrepaid(idle, settingsForm(undefined));
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ expectedVersion: -1 }));
  });

  it('tells the owner plainly that a newer save won', async () => {
    mocks.save.mockRejectedValue(
      new TRPCError({ code: 'CONFLICT', message: 'Settings were changed by someone else.' })
    );
    await expect(savePrepaid(idle, settingsForm('1'))).resolves.toEqual({
      status: 'error',
      message: 'Settings were changed by someone else.',
    });
  });
});

describe('R3.9 customer PIN reset version', () => {
  const pinForm = (expectedPinVersion: string | undefined) => {
    const data = new FormData();
    data.set('customerId', 'customer-a');
    data.set('customerPin', '7310');
    if (expectedPinVersion !== undefined) data.set('expectedPinVersion', expectedPinVersion);
    return data;
  };

  it('sends the PIN version the form was opened on and returns the one it created', async () => {
    mocks.setPin.mockResolvedValue({ accountId: 'account-a', pinVersion: 3 });
    await expect(setCustomerPrepaidPin(idle, pinForm('2'))).resolves.toMatchObject({
      status: 'saved',
      pin: { customerId: 'customer-a', version: 3 },
    });
    expect(mocks.setPin).toHaveBeenCalledWith({
      customerId: 'customer-a',
      customerPin: '7310',
      expectedPinVersion: 2,
    });
  });

  it('never reads a missing PIN version as the first one', async () => {
    mocks.setPin.mockResolvedValue({ accountId: 'account-a', pinVersion: 1 });
    await setCustomerPrepaidPin(idle, pinForm(undefined));
    expect(mocks.setPin).toHaveBeenCalledWith(expect.objectContaining({ expectedPinVersion: -1 }));
  });

  it('tells the owner plainly that a newer reset won', async () => {
    mocks.setPin.mockRejectedValue(new TRPCError({ code: 'CONFLICT', message: 'Reset again.' }));
    await expect(setCustomerPrepaidPin(idle, pinForm('1'))).resolves.toEqual({
      status: 'error',
      message: 'Reset again.',
    });
  });
});
