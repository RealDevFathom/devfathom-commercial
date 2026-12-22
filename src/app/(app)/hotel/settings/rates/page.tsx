import { OperationPage, type OperationQuery } from '@/components/hotel/operation-page';
import { Rates } from '@/components/hotel/rates-panel';

export default function Page(props: OperationQuery) {
  return (
    <OperationPage
      {...props}
      path="/hotel/settings/rates"
      description="Set room terms and publish dated prices. New versions apply to future quotes."
    >
      {(selection) => <Rates {...selection} />}
    </OperationPage>
  );
}
