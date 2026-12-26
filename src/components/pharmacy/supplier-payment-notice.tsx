/** The server checks the payer's live grants again when the payment is posted. */
export function SupplierPaymentNotice({
  id,
  selfApproval,
  source,
}: {
  id: string;
  selfApproval: boolean;
  source: 'invoice' | 'draft';
}) {
  return (
    <p id={id} className="max-w-sm text-sm whitespace-normal text-text-body">
      {selfApproval
        ? 'You will approve this payment yourself. The audit log will mark it as self-approved.'
        : `If you recorded this ${source}, another person must post the payment.`}
    </p>
  );
}
