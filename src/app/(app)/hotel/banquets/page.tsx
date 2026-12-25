import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { EventDiary } from '@/components/hotel/event-diary';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/banquets"
      description="Quote a function, reserve a space and settle the event account."
    >
      {(selection) => <EventDiary {...selection} />}
    </OperationPage>
  );
}
