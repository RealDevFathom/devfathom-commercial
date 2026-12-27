'use client';

import { useState } from 'react';
import { Input } from '@/components/ui/input';
import { StockLabelScanner } from './stock-label-scanner';

export function MissingLotFields({
  branchId,
  medicineName,
  batchNumber,
  printedExpiry,
}: {
  branchId?: string;
  medicineName: string;
  batchNumber: string | null;
  printedExpiry: string | null;
}) {
  const [batch, setBatch] = useState('');
  const [expiry, setExpiry] = useState('');
  return (
    <>
      {batchNumber === null ? (
        <label className="text-xs text-text-body">
          Batch number
          <Input
            className="mt-1 min-h-10"
            maxLength={160}
            name="batchNumber"
            value={batch}
            onChange={(event) => setBatch(event.target.value)}
          />
        </label>
      ) : null}
      {printedExpiry === null ? (
        <label className="text-xs text-text-body">
          Expiry as printed
          <Input
            className="mt-1 min-h-10"
            inputMode="numeric"
            maxLength={10}
            name="expiry"
            value={expiry}
            onChange={(event) => setExpiry(event.target.value)}
            pattern="\d{4}-\d{2}(-\d{2})?"
            placeholder="YYYY-MM or YYYY-MM-DD"
          />
        </label>
      ) : null}
      {branchId && (
        <StockLabelScanner
          mode="fill"
          branchId={branchId}
          medicineName={medicineName}
          batch={batchNumber ?? batch.trim()}
          expiry={printedExpiry ?? expiry.trim()}
          onFill={(fields) => {
            if (batchNumber === null && !batch.trim()) setBatch(fields.batch);
            if (printedExpiry === null && !expiry.trim()) setExpiry(fields.expiry);
          }}
        />
      )}
    </>
  );
}
