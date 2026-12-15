import { describe, expect, it, vi } from 'vitest';
import { ZodError } from 'zod';

import { DEFAULT_RECEIPT_LAYOUT } from '@/lib/receipts/configuration';
import { RawPrintValidationError } from '@/lib/restaurant/printing/contract';

import type { CounterReceipt, CounterReceiptLine } from './counter-receipt';
import {
  buildPharmacyReceiptEscPosJob,
  buildPharmacyReceiptPrintDocument,
  readPharmacyReceiptFormat,
  readPharmacyReceiptTaxIdentity,
  savePharmacyReceiptFormat,
} from './receipt-print';

const layout = { ...DEFAULT_RECEIPT_LAYOUT, paperWidth: 58 as const, browserPaper: 'A4' as const };
const taxIdentity = { ntn: 'TEST-NTN', strn: null };
const options = { layout, taxIdentity, reprint: false };

const line = (fields: Partial<CounterReceiptLine> = {}): CounterReceiptLine => ({
  saleLineId: 'line-test',
  identityStatus: 'ISSUED',
  medicineName: 'Synthetic tablet',
  strength: '50 mg',
  presentation: 'Box',
  batchNumber: 'LOT-A',
  expiresAt: '2028-03-01T00:00:00.000Z',
  saleUnit: 'UNIT',
  quantity: 1,
  canonicalUnits: 1,
  unitPriceMinor: 105,
  discountMinor: 0,
  lineTotalMinor: 105,
  ...fields,
});

const receipt = (fields: Partial<CounterReceipt> = {}): CounterReceipt => ({
  saleId: 'sale-test',
  receiptNumber: 42,
  branchName: 'Synthetic Pharmacy',
  businessDate: '2026-06-02',
  completedAt: '2026-06-02T00:01:59.900+05:00',
  currency: 'PKR',
  lines: [line()],
  tenders: [
    {
      tenderId: 'tender-test',
      type: 'CASH',
      amountMinor: 105,
      changeGivenMinor: 95,
      cashReceivedMinor: 200,
    },
  ],
  totals: { grossMinor: 105, discountMinor: 0, netMinor: 105, tenderedMinor: 105, changeMinor: 95 },
  ...fields,
});

describe('pharmacy ESC/POS receipt', () => {
  it('renders issued English facts in local time and exact minor units without inventing a tax breakdown', () => {
    const document = buildPharmacyReceiptPrintDocument(receipt(), 'en', options);
    expect(document).toMatchObject({
      type: 'RECEIPT',
      reference: 'receipt:42',
      title: 'Receipt 42',
      createdAt: '2026-06-01T19:01:59.900Z',
      lines: [{ quantity: 1, label: 'Synthetic tablet - 50 mg - Box' }],
      receiptSnapshot: {
        layout: { ...layout, headerText: 'Original' },
        facts: {
          invoiceNumber: '42',
          issuedAt: 'Date: 2026-06-02 00:01 PKT',
          taxBreakdown: 'UNAVAILABLE',
          taxLines: ['NTN: TEST-NTN'],
          totals: [
            'PKR',
            'Gross: 1.05',
            'Discount: 0.00',
            'Total: 1.05',
            'Tendered: 1.05',
            'Cash received: 2.00',
            'Change: 0.95',
          ],
          payments: ['Cash: 1.05'],
        },
      },
    });
  });

  it('encodes a marked reprint at the configured roll width without changing the receipt identity', () => {
    const issued = receipt();
    const original = buildPharmacyReceiptEscPosJob(issued, 'en', options);
    const copy = buildPharmacyReceiptEscPosJob(issued, 'en', { ...options, reprint: true });
    const bytes = Buffer.from(copy.escPos.data, 'base64');
    expect(copy).toMatchObject({
      paperWidth: 58,
      reprint: true,
      escPos: { encoding: 'base64', byteCount: bytes.length },
    });
    expect(copy.document).toMatchObject({
      reference: original.document.reference,
      createdAt: original.document.createdAt,
      title: 'Receipt 42 (reprint)',
    });
    expect(original.reprint).toBe(false);
    expect(Buffer.from(original.escPos.data, 'base64').toString('ascii')).not.toContain('REPRINT');
    expect(bytes.toString('ascii')).toContain('REPRINT - not a new sale');
    expect(issued.receiptNumber).toBe(42);
  });

  it('keeps frozen identity, counter and offline details, and distinguishes unavailable from unrecorded lots', () => {
    const allocation = {
      allocationId: 'allocation-test',
      inventoryLotId: 'lot-test',
      batchNumber: null,
      expiresAt: null,
      canonicalUnits: 1,
    };
    const document = buildPharmacyReceiptPrintDocument(
      receipt({
        cashierName: 'Synthetic cashier',
        counterLabel: 'Counter A',
        offlineReference: 41,
        cashMemoIdentity: { ntn: 'FROZEN-NTN', strn: null },
        tenders: [],
        lines: [
          line({ allocations: [allocation] }),
          line({
            saleLineId: 'older-line',
            identityStatus: 'UNAVAILABLE',
            allocations: [{ ...allocation, batchNumber: 'NOT-ISSUED', expiresAt: '2028-03-01' }],
          }),
        ],
      }),
      'en',
      options
    );
    const facts = document.receiptSnapshot?.facts;
    expect(facts?.issuedAt).toContain(
      '\nCounter A\nPrinted offline as receipt 41\nCashier: Synthetic cashier'
    );
    expect(facts?.taxLines).toEqual(['NTN: FROZEN-NTN']);
    expect(facts?.lines[0]).toContain(
      'Batch not recorded | Expiry not recorded | Tablets/units: 1'
    );
    expect(facts?.lines[1]).toContain('Original item details unavailable');
    expect(facts?.lines[1]).toContain('Batch: Unavailable | Expiry: Unavailable');
    expect(facts?.lines[1]).not.toContain('NOT-ISSUED');
    expect(facts?.payments).toEqual(['Payment details unavailable']);
    expect(facts?.totals.join('\n')).not.toContain('Cash received');
  });

  it.each([{ receiptNumber: null }, { completedAt: null }, { completedAt: '' }])(
    'refuses an unissued receipt %#',
    (fields) => {
      expect(() => buildPharmacyReceiptPrintDocument(receipt(fields), 'en', options)).toThrow(
        expect.objectContaining({ name: 'PharmacyReceiptPrintError', reason: 'RECEIPT_NOT_ISSUED' })
      );
    }
  );

  it.each([
    ['Urdu locale', 'ur', receipt()],
    ['English receipt with Unicode branch text', 'en', receipt({ branchName: 'Café Pharmacy' })],
    [
      'English receipt with Unicode item text',
      'en',
      receipt({ lines: [line({ medicineName: 'Café tablet' })] }),
    ],
  ] as const)('sends %s to browser/OS printing', (_label, locale, input) => {
    expect(() => buildPharmacyReceiptEscPosJob(input, locale, options)).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_PRINT_TEXT', fallback: 'BROWSER_OS' })
    );
  });

  it.each([
    ['no lines', receipt({ lines: [] })],
    [
      'blank issued identity',
      receipt({ lines: [line({ medicineName: '', strength: null, presentation: '' })] }),
    ],
    ['blank business name', receipt({ branchName: '' })],
    ['zero quantity', receipt({ lines: [line({ quantity: 0 })] })],
    ['negative quantity', receipt({ lines: [line({ quantity: -1 })] })],
    ['above the raw-print quantity limit', receipt({ lines: [line({ quantity: 1000 })] })],
    [
      'above the raw-print line limit',
      receipt({ lines: Array.from({ length: 201 }, () => line()) }),
    ],
    ['fractional unit price', receipt({ lines: [line({ unitPriceMinor: 1.5 })] })],
    [
      'unsafe line total',
      receipt({ lines: [line({ lineTotalMinor: Number.MAX_SAFE_INTEGER + 1 })] }),
    ],
    ['nonfinite totals', receipt({ totals: { ...receipt().totals, netMinor: Infinity } })],
    ['fractional tender', receipt({ tenders: [{ ...receipt().tenders[0]!, amountMinor: 1.5 }] })],
    [
      'negative cash received',
      receipt({ tenders: [{ ...receipt().tenders[0]!, cashReceivedMinor: -1 }] }),
    ],
    [
      'cash received sum overflow',
      receipt({
        tenders: [
          { ...receipt().tenders[0]!, cashReceivedMinor: Number.MAX_SAFE_INTEGER },
          { ...receipt().tenders[0]!, cashReceivedMinor: 1 },
        ],
      }),
    ],
  ] as const)('refuses %s without a browser fallback', (_label, input) => {
    const build = () => buildPharmacyReceiptPrintDocument(input, 'en', options);
    expect(build).toThrow(RawPrintValidationError);
    expect(build).toThrow(
      expect.objectContaining({ code: 'INVALID_PRINT_DOCUMENT', fallback: null })
    );
  });

  it('accepts the raw-print limits, truncates only labels beyond 160, and preserves safe signed money', () => {
    const fullLabel = 'X'.repeat(160);
    const overflowLabel = 'Y'.repeat(161);
    const document = buildPharmacyReceiptPrintDocument(
      receipt({
        lines: [
          line({ quantity: 999, medicineName: fullLabel, strength: null, presentation: '' }),
          line({ medicineName: overflowLabel, strength: null, presentation: '' }),
          ...Array.from({ length: 198 }, () => line()),
        ],
        totals: { ...receipt().totals, grossMinor: Number.MAX_SAFE_INTEGER, changeMinor: -1 },
      }),
      'en',
      options
    );
    expect(document.lines).toHaveLength(200);
    expect(document.lines.slice(0, 2)).toEqual([
      { quantity: 999, label: fullLabel },
      { quantity: 1, label: `${'Y'.repeat(157)}...` },
    ]);
    expect(document.receiptSnapshot?.facts.lines[1]?.split('\n')[0]).toBe(overflowLabel);
    expect(document.receiptSnapshot?.facts.totals).toEqual(
      expect.arrayContaining(['Gross: 90,071,992,547,409.91', 'Change: -0.01'])
    );
  });
});

describe('pharmacy receipt configuration and identity queries', () => {
  const scope = { organizationId: 'synthetic-business', branchId: 'synthetic-branch' };
  const findBranch = vi.fn();
  const findProfile = vi.fn();
  const updateMany = vi.fn();
  const db = {
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    auditLog: { create: vi.fn() },
    pharmacyBranch: { findFirst: findBranch, updateMany },
    branchRegulatoryProfile: { findFirst: findProfile },
  } as unknown as Parameters<typeof savePharmacyReceiptFormat>[0];

  it('uses defaults for absent and invalid layouts and refuses unavailable branches', async () => {
    findBranch.mockResolvedValueOnce({ receiptLayout: null, receiptLayoutRevision: 0 });
    await expect(readPharmacyReceiptFormat(db, scope)).resolves.toEqual({
      layout: DEFAULT_RECEIPT_LAYOUT,
      revision: 0,
    });
    expect(findBranch).toHaveBeenLastCalledWith({
      where: { id: scope.branchId, organizationId: scope.organizationId, active: true },
      select: { receiptLayout: true, receiptLayoutRevision: true },
    });

    findBranch.mockResolvedValueOnce({
      receiptLayout: { ...layout, paperWidth: 61 },
      receiptLayoutRevision: 1,
    });
    await expect(readPharmacyReceiptFormat(db, scope)).resolves.toEqual({
      layout: DEFAULT_RECEIPT_LAYOUT,
      revision: 1,
    });

    findBranch.mockResolvedValueOnce(null);
    await expect(readPharmacyReceiptFormat(db, scope)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('returns only recognizable text from the latest in-force profile as of the local day', async () => {
    findProfile.mockResolvedValueOnce({
      premises: { addressLine: 12, city: '  Test City  ', phone: '  ' },
      licenceNumber: ' TEST-LIC ',
      ntn: '  ',
      strn: ' TEST-STRN ',
      provinceCode: ' PB ',
      licenceValidFrom: new Date('2026-06-01'),
      licenceValidTo: new Date('2027-06-01'),
      qualifiedPersonRegistration: ' TEST-RPH ',
    });
    await expect(
      readPharmacyReceiptTaxIdentity(db, scope, new Date('2026-06-01T19:00:00Z'), 'Asia/Karachi')
    ).resolves.toEqual({
      address: 'Test City',
      phone: null,
      licenceNumber: 'TEST-LIC',
      ntn: null,
      strn: 'TEST-STRN',
      provinceCode: 'PB',
      licenceValidFrom: '2026-06-01T00:00:00.000Z',
      licenceValidTo: '2027-06-01T00:00:00.000Z',
      pharmacistRegistration: 'TEST-RPH',
    });
    const cutoff = new Date('2026-06-02');
    expect(findProfile).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          ...scope,
          effectiveFrom: { lte: cutoff },
          OR: [{ effectiveTo: null }, { effectiveTo: { gt: cutoff } }],
        },
        orderBy: [{ effectiveFrom: 'desc' }, { version: 'desc' }],
      })
    );
  });

  it.each([
    { branchId: '' },
    { branchId: 'X'.repeat(129) },
    { revision: -1 },
    { revision: 0.5 },
    { revision: 2_147_483_647 },
    { layout: { ...layout, footerText: 'X'.repeat(501) } },
  ])('refuses a malformed save before any write %#', async (overrides) => {
    updateMany.mockClear();
    await expect(
      savePharmacyReceiptFormat(db, scope.organizationId, {
        actorId: 'synthetic-user',
        branchId: scope.branchId,
        revision: 0,
        layout,
        ...overrides,
      })
    ).rejects.toBeInstanceOf(ZodError);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('scopes a maximum-revision write and refuses when the match count is not exactly one', async () => {
    const input = {
      actorId: 'synthetic-user',
      branchId: 'X'.repeat(128),
      revision: 2_147_483_646,
      layout: { ...layout, footerText: 'X'.repeat(500) },
    };
    updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(savePharmacyReceiptFormat(db, scope.organizationId, input)).resolves.toEqual({
      layout: input.layout,
      revision: 2_147_483_647,
    });
    expect(updateMany).toHaveBeenLastCalledWith({
      where: {
        id: input.branchId,
        organizationId: scope.organizationId,
        active: true,
        receiptLayoutRevision: input.revision,
      },
      data: { receiptLayout: input.layout, receiptLayoutRevision: { increment: 1 } },
    });
    for (const count of [0, 2]) {
      updateMany.mockResolvedValueOnce({ count });
      await expect(
        savePharmacyReceiptFormat(db, scope.organizationId, input)
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    }
  });
});
