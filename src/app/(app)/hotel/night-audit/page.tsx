import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { NightAudit } from '@/components/hotel/close-panel';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/night-audit"
      description="Review departures and unclaimed arrivals before posting the night and advancing the business date."
    >
      {(selection) => <NightAudit {...selection} />}
    </OperationPage>
  );
}
