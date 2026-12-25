import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { Maintenance } from '@/components/hotel/room-service-panel';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/maintenance"
      description="Follow repairs and lost property from assignment to resolution."
    >
      {(selection) => <Maintenance {...selection} />}
    </OperationPage>
  );
}
