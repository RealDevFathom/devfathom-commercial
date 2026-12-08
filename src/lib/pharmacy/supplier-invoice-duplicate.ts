import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * DEV-679 duplicate-bill guard. A supplier invoice is filed once per supplier:
 * the database already refuses the exact same reference, and this also catches
 * the same bill typed (or read off a photo) in another letter case, before a
 * second receipt is drafted for it. Every receipt counts, drafted, posted or
 * reversed, because each one already used the bill.
 */
export type DuplicateSupplierInvoice = { id: string; reference: string; status: string };

export async function findDuplicateSupplierInvoice(
  db: Pick<ScopedDb, 'pharmacyGoodsReceipt'>,
  input: { organizationId: string; supplierId: string; supplierInvoiceRef: string }
): Promise<DuplicateSupplierInvoice | null> {
  const ref = input.supplierInvoiceRef.trim();
  if (!ref) return null;
  const found = await db.pharmacyGoodsReceipt.findFirst({
    where: {
      organizationId: input.organizationId,
      supplierId: input.supplierId,
      supplierInvoiceRef: { equals: ref, mode: 'insensitive' },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, reference: true, status: true },
  });
  return found ?? null;
}

/** A refusal that names the bill and, when known, the receipt that already holds it. */
export class DuplicateSupplierInvoiceError extends Error {
  readonly reason = 'DUPLICATE_SUPPLIER_INVOICE';
  constructor(
    readonly supplierInvoiceRef: string,
    readonly existing: DuplicateSupplierInvoice | null
  ) {
    super(
      existing
        ? `Supplier invoice ${supplierInvoiceRef} is already filed as receipt ${existing.reference}. A bill is received once.`
        : `Supplier invoice ${supplierInvoiceRef} is already filed as a receipt from this supplier. A bill is received once.`
    );
    this.name = 'DuplicateSupplierInvoiceError';
  }
}

/**
 * P31a: check-and-file for one supplier bill. Call inside the transaction that
 * inserts the receipt. A transaction-scoped advisory lock on the normalized
 * number (organization, supplier, lower(btrim(ref)): the same key as the
 * `pharmacy_goods_receipts_supplier_invoice_ci_key` index) makes a second
 * receipt for the same bill wait for the first to commit or roll back, then see
 * it. The index is the backstop for any writer that skips this check.
 */
export async function assertSupplierInvoiceUnfiled(
  db: Pick<ScopedDb, 'pharmacyGoodsReceipt' | '$queryRaw'>,
  input: { organizationId: string; supplierId: string; supplierInvoiceRef: string }
): Promise<void> {
  const ref = input.supplierInvoiceRef.trim();
  if (!ref) return;
  await db.$queryRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${'pharmacy-supplier-invoice:'} || ${input.organizationId} || ':' || ${input.supplierId} || ':' || lower(btrim(${ref})), 0))`
  );
  const duplicate = await findDuplicateSupplierInvoice(db, input);
  if (duplicate) throw new DuplicateSupplierInvoiceError(ref, duplicate);
}

/** The unique keys that file a supplier bill once; a violation of either is a duplicate bill. */
const SUPPLIER_INVOICE_KEYS = [
  'pharmacy_goods_receipts_supplier_invoice_ci_key',
  'pharmacy_goods_receipts_org_invoice_key',
];

export function isSupplierInvoiceUniqueViolation(error: unknown): boolean {
  if ((error as { code?: unknown } | null)?.code !== 'P2002') return false;
  const meta = (error as { meta?: unknown }).meta;
  const text = `${JSON.stringify(meta ?? {})} ${error instanceof Error ? error.message : ''}`;
  return SUPPLIER_INVOICE_KEYS.some((name) => text.includes(name));
}
