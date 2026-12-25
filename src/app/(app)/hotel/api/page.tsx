import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { Integrations } from '@/components/hotel/distribution-panel';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/api"
      description="Manage partner keys and export accounting entries."
    >
      {(selection) => <Integrations {...selection} />}
    </OperationPage>
  );
}
