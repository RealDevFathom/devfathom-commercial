import { StayPage, type StayPageProps } from '@/components/hotel/stay-page';

export const metadata = { title: 'Reservations' };

export default function ReservationsPage(props: StayPageProps) {
  return <StayPage {...props} desk={false} />;
}
