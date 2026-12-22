import { StayPage, type StayPageProps } from '@/components/hotel/stay-page';

export const metadata = { title: 'Availability' };

export default function AvailabilityPage(props: StayPageProps) {
  return <StayPage {...props} desk={false} availability />;
}
