import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { Payments } from '@/components/hotel/folio-panel';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/payments"
      description="Reconcile receipts and refunds by tender for a business date."
    >
      {(selection) => <Payments {...selection} />}
    </OperationPage>
  );
}
