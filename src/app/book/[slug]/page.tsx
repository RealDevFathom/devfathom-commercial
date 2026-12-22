import type { Metadata } from 'next';
import { DirectBooking } from '@/components/hotel/direct-booking';
export const metadata: Metadata = { title: 'Book a stay', referrer: 'no-referrer' };

export default async function BookingPage({ params }: { params: Promise<{ slug: string }> }) {
  return <DirectBooking slug={(await params).slug} />;
}
