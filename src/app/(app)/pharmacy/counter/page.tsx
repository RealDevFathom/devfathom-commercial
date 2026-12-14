import type { Metadata } from 'next';

import { PharmacyCounterConsole } from '@/components/pharmacy/counter/counter-console';

export const metadata: Metadata = { title: 'Pharmacy counter' };

export default async function PharmacyCounterPage({
  searchParams,
}: {
  searchParams: Promise<{
    orderSaleId?: string;
    branchId?: string | string[];
    khataAccountId?: string | string[];
  }>;
}) {
  const { orderSaleId, branchId, khataAccountId } = await searchParams;
  const initialBranchId = typeof branchId === 'string' ? branchId : undefined;
  const initialKhataAccountId =
    initialBranchId &&
    typeof khataAccountId === 'string' &&
    khataAccountId.trim().length > 0 &&
    khataAccountId.trim().length <= 128
      ? khataAccountId.trim()
      : undefined;
  return (
    <PharmacyCounterConsole
      initialSaleId={orderSaleId}
      initialBranchId={initialBranchId}
      initialKhataAccountId={initialKhataAccountId}
    />
  );
}
