import { describe, expect, it, vi } from 'vitest';
import { findDuplicateSupplierInvoice } from './supplier-invoice-duplicate';

const scope = { organizationId: 'fixture-business', supplierId: 'fixture-supplier' };

function fixture() {
  const findFirst = vi.fn();
  const db = { pharmacyGoodsReceipt: { findFirst } } as unknown as Parameters<
    typeof findDuplicateSupplierInvoice
  >[0];
  return { db, findFirst };
}

describe('findDuplicateSupplierInvoice', () => {
  it.each(['', ' \t\n '])(
    'does not query for a blank reference (%j)',
    async (supplierInvoiceRef) => {
      const { db, findFirst } = fixture();
      await expect(
        findDuplicateSupplierInvoice(db, { ...scope, supplierInvoiceRef })
      ).resolves.toBeNull();
      expect(findFirst).not.toHaveBeenCalled();
    }
  );

  it.each(['DRAFT', 'POSTED', 'REVERSED', 'CANCELLED'])('counts a %s receipt', async (status) => {
    const { db, findFirst } = fixture();
    const match = { id: 'fixture-receipt', reference: 'GR-1', status };
    findFirst.mockResolvedValue(match);

    await expect(
      findDuplicateSupplierInvoice(db, { ...scope, supplierInvoiceRef: ' \tInV-42\n' })
    ).resolves.toEqual(match);
    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: { ...scope, supplierInvoiceRef: { equals: 'InV-42', mode: 'insensitive' } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, reference: true, status: true },
    });
  });

  it.each(['0', '-1', 'R'.repeat(200)])('uses the entire nonblank reference (%s)', async (ref) => {
    const { db, findFirst } = fixture();
    findFirst.mockResolvedValue(null);

    await expect(
      findDuplicateSupplierInvoice(db, { ...scope, supplierInvoiceRef: ref })
    ).resolves.toBeNull();
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ...scope, supplierInvoiceRef: { equals: ref, mode: 'insensitive' } },
      })
    );
  });

  it('propagates read failures instead of treating them as no duplicate', async () => {
    const { db, findFirst } = fixture();
    const failure = new Error('fixture database unavailable');
    findFirst.mockRejectedValue(failure);
    await expect(
      findDuplicateSupplierInvoice(db, { ...scope, supplierInvoiceRef: 'INV-42' })
    ).rejects.toBe(failure);
  });
});
