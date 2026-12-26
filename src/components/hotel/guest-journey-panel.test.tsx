import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GuestJourney } from './guest-journey-panel';

const journey = vi.hoisted(() => ({ status: 'Declined' }));
vi.mock('@/lib/trpc', () => {
  const mutation = { useMutation: () => ({ isPending: false, isSuccess: false }) };
  return {
    trpc: {
      hotelJourneys: {
        stays: { useQuery: () => ({ data: [] }) },
        detail: {
          useQuery: () => ({
            data: {
              consents: [],
              canOffer: true,
              extras: [],
              offers: [
                {
                  id: 'transfer',
                  name: 'Airport transfer',
                  currency: 'PKR',
                  amount: 385000,
                  status: journey.status,
                  expiresAt: new Date('2027-01-01'),
                },
              ],
              outbox: [],
              quiet: null,
              approved: 1,
              finance: true,
              timezone: 'Asia/Karachi',
            },
          }),
        },
        offer: { useMutation: () => ({ isSuccess: true, data: { id: 'transfer' } }) },
        consent: mutation,
        decide: mutation,
        run: mutation,
      },
    },
  };
});

afterEach(cleanup);

describe('Guest journey offer feedback', () => {
  it.each(['Declined', 'Accepted', 'Expired', 'Unavailable'])(
    'reports a replayed %s offer without promising an action',
    (status) => {
      journey.status = status;
      render(
        <GuestJourney branchId="branch" capabilities={[]} support={false} reservationId="stay" />
      );
      expect(screen.getByText(`This offer is already ${status.toLowerCase()}.`)).toBeVisible();
      expect(screen.queryByText('Offer available below.')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Prepare offer' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Guest accepted' })).not.toBeInTheDocument();
    }
  );

  it('offers a decision for an open quote', () => {
    journey.status = 'Open';
    render(
      <GuestJourney branchId="branch" capabilities={[]} support={false} reservationId="stay" />
    );
    expect(screen.getByText('Offer available below.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Guest accepted' })).toBeEnabled();
  });
});
