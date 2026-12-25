import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { Accounts } from '@/components/hotel/distribution-panel';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/agents"
      description="Link agency bookings and track earned commission."
    >
      {(selection) => <Accounts {...selection} />}
    </OperationPage>
  );
}
