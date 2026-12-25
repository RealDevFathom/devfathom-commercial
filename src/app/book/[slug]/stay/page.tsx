import type { Metadata } from 'next';
import { DirectBooking } from '@/components/hotel/direct-booking';

export const metadata: Metadata = {
  title: 'Your stay',
  robots: { index: false, follow: false, nocache: true },
  referrer: 'no-referrer',
};

export default async function GuestStayPage({ params }: { params: Promise<{ slug: string }> }) {
  return <DirectBooking slug={(await params).slug} guest />;
}
