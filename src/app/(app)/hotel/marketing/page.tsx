import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { GuestCampaigns } from '@/components/hotel/guest-journey-panel';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/marketing"
      description="Preview an opted-in audience for an in-stay message or a review request."
    >
      {(selection) => <GuestCampaigns {...selection} />}
    </OperationPage>
  );
}
