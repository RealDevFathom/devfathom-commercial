import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { HotelReports } from '@/components/hotel/close-panel';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/reports"
      description="Compare room performance, revenue and outstanding guest balances."
    >
      {(selection) => <HotelReports {...selection} />}
    </OperationPage>
  );
}
