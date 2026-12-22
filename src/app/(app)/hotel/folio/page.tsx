import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { Folios } from '@/components/hotel/folio-panel';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/folio"
      description="Review a guest bill, post charges and record settlement."
    >
      {(selection) => <Folios {...selection} />}
    </OperationPage>
  );
}
