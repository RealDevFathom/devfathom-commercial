import { StayPage, type StayPageProps } from '@/components/hotel/stay-page';

export const metadata = { title: 'Front desk' };

export default function FrontDeskPage(props: StayPageProps) {
  return <StayPage {...props} desk />;
}
