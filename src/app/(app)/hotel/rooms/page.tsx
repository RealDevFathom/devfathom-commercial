import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { Housekeeping } from '@/components/hotel/room-service-panel';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/rooms"
      description="Assign cleaning, inspect vacant rooms and track open tasks."
    >
      {(selection) => <Housekeeping {...selection} />}
    </OperationPage>
  );
}
