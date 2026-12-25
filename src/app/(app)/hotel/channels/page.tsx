import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { Accounts } from '@/components/hotel/distribution-panel';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/channels"
      description="Publish direct rates and reconcile external reservations."
    >
      {(selection) => <Accounts channel {...selection} />}
    </OperationPage>
  );
}
