import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { GuestJourney } from '@/components/hotel/guest-journey-panel';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/upsell"
      description="Record guest preferences, prepare add-ons and review messages for a stay."
    >
      {(selection) => <GuestJourney {...selection} />}
    </OperationPage>
  );
}
