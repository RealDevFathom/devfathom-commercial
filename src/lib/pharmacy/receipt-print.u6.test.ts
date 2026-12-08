import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_RECEIPT_LAYOUT } from '@/lib/receipts/configuration';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { receiptDesignSample } from './receipt-design-sample';
import { receiptDesign } from './receipt-layout';
import { readReceiptLogo } from './receipt-logo';
import {
  buildPharmacyReceiptEscPosJob,
  buildPharmacyReceiptPrintDocument,
  readPharmacyReceiptFormat,
  readPharmacyReceiptTaxIdentity,
  savePharmacyReceiptFormat,
} from './receipt-print';

vi.mock('./receipt-logo', () => ({ readReceiptLogo: vi.fn() }));

const scope = Object.freeze({ organizationId: 'org-u6', branchId: 'branch-u6' });
const noTax = Object.freeze({ ntn: null, strn: null });
const logo = { assetId: '00000000-0000-4000-8000-000000000006', maxWidthMm: 16 };
const pngBase64 = 'cG5n';
const reprintMark = 'REPRINT - not a new sale';

function freezeInput<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freezeInput);
    Object.freeze(value);
  }
  return value;
}

const builders = [
  { label: 'print document', build: buildPharmacyReceiptPrintDocument },
  { label: 'ESC/POS job', build: buildPharmacyReceiptEscPosJob },
];

describe.each(builders)('$label refusals', ({ build }) => {
  it.each([
    {
      label: 'empty lines and tenders',
      receipt: { ...receiptDesignSample, lines: [], tenders: [] },
      error: { code: 'INVALID_PRINT_DOCUMENT', fallback: null },
      reprint: false,
    },
    {
      label: 'missing completion time despite an assigned number',
      receipt: { ...receiptDesignSample, completedAt: null },
      error: { name: 'PharmacyReceiptPrintError', reason: 'RECEIPT_NOT_ISSUED' },
      reprint: false,
    },
    // A void only transitions an open/held bill. It has no issued facts to mark as a copy.
    {
      label: 'a request for a marked copy of a voided, never-issued bill',
      receipt: { ...receiptDesignSample, receiptNumber: null, completedAt: null, tenders: [] },
      error: { name: 'PharmacyReceiptPrintError', reason: 'RECEIPT_NOT_ISSUED' },
      reprint: true,
    },
    {
      label: 'an accented character in the printed branch name',
      receipt: { ...receiptDesignSample, branchName: 'Sample Pharmacie Étoile' },
      error: { code: 'UNSUPPORTED_PRINT_TEXT', fallback: 'BROWSER_OS' },
      reprint: false,
    },
  ])('refuses $label', ({ receipt, error, reprint }) => {
    expect(() =>
      build(freezeInput(structuredClone(receipt)), 'en', {
        layout: DEFAULT_RECEIPT_LAYOUT,
        taxIdentity: noTax,
        reprint,
      })
    ).toThrow(expect.objectContaining(error));
  });
});

describe('buildPharmacyReceiptPrintDocument', () => {
  it.each([
    { paisa: Number.MAX_SAFE_INTEGER - 1, printed: '90,071,992,547,409.90' },
    { paisa: Number.MAX_SAFE_INTEGER, printed: '90,071,992,547,409.91' },
  ])('preserves $paisa paisa across the validated document', ({ paisa, printed }) => {
    const receipt = {
      ...structuredClone(receiptDesignSample),
      counterLabel: null,
      cashierName: undefined,
      lines: [
        {
          ...receiptDesignSample.lines[0]!,
          strength: null,
          quantity: 1,
          canonicalUnits: 1,
          unitPriceMinor: paisa,
          discountMinor: 0,
          lineTotalMinor: paisa,
        },
      ],
      tenders: [{ tenderId: 'cash-u6', type: 'CASH', amountMinor: paisa, changeGivenMinor: null }],
      totals: {
        grossMinor: paisa,
        discountMinor: 0,
        netMinor: paisa,
        tenderedMinor: paisa,
        changeMinor: 0,
      },
    };
    const options = {
      layout: receiptDesign(null),
      taxIdentity: { ...noTax, address: null, phone: undefined },
      reprint: true,
    };
    const before = structuredClone([receipt, options]);
    const document = buildPharmacyReceiptPrintDocument(
      freezeInput(receipt),
      'en',
      freezeInput(options)
    );
    expect(document).toMatchObject({
      reference: 'receipt:101',
      title: 'Receipt 101 (reprint)',
      receiptSnapshot: {
        facts: {
          lines: [expect.stringContaining(`1 x ${printed}\nAmount: ${printed}`)],
          issuedAt: 'Date: 2026-10-01 11:15 PKT',
          taxLines: [],
          totals: expect.arrayContaining([`Total: ${printed}`]),
          payments: [`Cash: ${printed}`],
        },
      },
    });
    expect([receipt, options]).toStrictEqual(before);
  });

  // The document builder validates protected facts but misses unprintable active v2 branding.
  it.fails('rejects non-ASCII v2 branding before returning a raw document', () => {
    const layout = { ...receiptDesign(null), headerText: 'Bienvenue à la pharmacie' };
    expect(() =>
      buildPharmacyReceiptPrintDocument(receiptDesignSample, 'en', {
        layout,
        taxIdentity: noTax,
        reprint: false,
      })
    ).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_PRINT_TEXT', fallback: 'BROWSER_OS' }));
  });
});

describe('buildPharmacyReceiptEscPosJob', () => {
  it.each([
    {
      paperWidth: 58,
      reprint: true,
      wrapped: ['ABCDEFGHIJKLMNOPQRSTUVWXYZ012345', '6789abcdefghijklmnopqrstuvwxyz'],
    },
    {
      paperWidth: 80,
      reprint: false,
      wrapped: ['ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijkl', 'mnopqrstuvwxyz'],
    },
  ] as const)(
    'wraps an unbroken issued line at $paperWidth mm',
    ({ paperWidth, reprint, wrapped }) => {
      const receipt = structuredClone(receiptDesignSample);
      Object.assign(receipt.lines[0]!, {
        medicineName: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuvwxyz',
        strength: null,
        presentation: '',
      });
      const options = {
        layout: { ...receiptDesign(null), paperWidth, footerText: '', browserPaper: 'A4' as const },
        taxIdentity: { ...noTax },
        reprint,
      };
      const before = structuredClone([receipt, options]);
      const job = buildPharmacyReceiptEscPosJob(freezeInput(receipt), 'en', freezeInput(options));
      expect(job).toMatchObject({
        paperWidth,
        reprint,
        document: { receiptSnapshot: { layout: { paperWidth } } },
      });

      const bytes = Buffer.from(job.escPos.data, 'base64');
      const rows = bytes.subarray(2, -3).toString('latin1').trimEnd().split('\n');
      const start = rows.indexOf(wrapped[0]);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(rows.slice(start, start + wrapped.length)).toEqual(wrapped);
      expect(rows.slice(-2)).toEqual(['Cash: 29.00', reprint ? reprintMark : 'Original']);
      expect([receipt, options]).toStrictEqual(before);
    }
  );
});

describe('readPharmacyReceiptFormat', () => {
  it.each([
    { label: 'null', stored: null, expected: DEFAULT_RECEIPT_LAYOUT },
    { label: 'empty', stored: {}, expected: DEFAULT_RECEIPT_LAYOUT },
    {
      label: 'saved 58 mm',
      stored: { ...DEFAULT_RECEIPT_LAYOUT, paperWidth: 58 },
      expected: { ...DEFAULT_RECEIPT_LAYOUT, paperWidth: 58 },
    },
  ])(
    'reads $label settings from the scoped branch without mutating them',
    async ({ stored, expected }) => {
      const branch = { receiptLayout: stored, receiptLayoutRevision: 4 };
      const before = structuredClone(branch);
      const findFirst = vi.fn().mockResolvedValue(freezeInput(branch));
      const db = { pharmacyBranch: { findFirst } } as unknown as Parameters<
        typeof readPharmacyReceiptFormat
      >[0];
      await expect(readPharmacyReceiptFormat(db, scope)).resolves.toStrictEqual({
        layout: expected,
        revision: 4,
      });
      expect(findFirst).toHaveBeenCalledExactlyOnceWith({
        where: { id: scope.branchId, organizationId: scope.organizationId, active: true },
        select: { receiptLayout: true, receiptLayoutRevision: true },
      });
      expect(branch).toStrictEqual(before);
    }
  );
});

describe('readPharmacyReceiptTaxIdentity', () => {
  it.each([
    { timeZone: null, premises: null, expected: { address: null } },
    { timeZone: undefined, premises: {}, expected: { address: null } },
    {
      timeZone: null,
      premises: { addressLine: 12, city: ' Sample City ', registeredName: ' Sample Pharmacy ' },
      expected: { address: 'Sample City', registeredName: 'Sample Pharmacy' },
    },
  ])(
    'normalizes sparse premises with timezone $timeZone',
    async ({ timeZone, premises, expected }) => {
      const profile = { premises, ntn: null, strn: ' SAMPLE-STRN ' };
      const at = new Date('2026-10-01T06:15:00.000Z');
      const before = structuredClone([profile, at]);
      const findFirst = vi.fn().mockResolvedValue(freezeInput(profile));
      const db = { branchRegulatoryProfile: { findFirst } } as unknown as Parameters<
        typeof readPharmacyReceiptTaxIdentity
      >[0];
      await expect(
        readPharmacyReceiptTaxIdentity(db, scope, freezeInput(at), timeZone)
      ).resolves.toStrictEqual({
        phone: null,
        licenceNumber: null,
        ntn: null,
        strn: 'SAMPLE-STRN',
        provinceCode: null,
        licenceValidFrom: null,
        licenceValidTo: null,
        pharmacistRegistration: null,
        ...expected,
      });
      expect(findFirst).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          where: {
            ...scope,
            effectiveFrom: { lte: before[1] },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: before[1] } }],
          },
        })
      );
      expect([profile, at]).toStrictEqual(before);
    }
  );
});

describe('savePharmacyReceiptFormat', () => {
  it.each(['empty branch', 'unavailable logo', 'available logo'] as const)(
    'handles %s without mutating the request',
    async (scenario) => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const create = vi.fn();
      const transaction = vi.fn(async (write) =>
        write({ pharmacyBranch: { updateMany }, auditLog: { create } })
      );
      const db = { $transaction: transaction } as unknown as ScopedDb;
      const layout = { ...receiptDesign(null), logo: { ...logo } };
      const request = {
        actorId: 'actor-u6',
        branchId: scenario === 'empty branch' ? '' : scope.branchId,
        revision: 4,
        layout,
      };
      const before = structuredClone(request);
      const readLogo = vi.mocked(readReceiptLogo).mockReset();
      if (scenario === 'available logo') readLogo.mockResolvedValueOnce(pngBase64);
      if (scenario === 'unavailable logo')
        readLogo.mockRejectedValueOnce(new Error('Absent fixture'));

      const result = savePharmacyReceiptFormat(db, scope.organizationId, freezeInput(request));
      if (scenario === 'empty branch') {
        await expect(result).rejects.toMatchObject({
          issues: [expect.objectContaining({ path: ['branchId'] })],
        });
        expect(readLogo).not.toHaveBeenCalled();
        expect(transaction).not.toHaveBeenCalled();
      } else {
        expect(readLogo).toHaveBeenCalledExactlyOnceWith(scope, logo.assetId);
        if (scenario === 'unavailable logo') {
          await expect(result).rejects.toMatchObject({
            code: 'BAD_REQUEST',
            message: 'Upload this logo again for this branch.',
          });
          expect(transaction).not.toHaveBeenCalled();
        } else {
          await expect(result).resolves.toStrictEqual({ layout, revision: 5 });
          expect(transaction).toHaveBeenCalledTimes(1);
          expect(updateMany).toHaveBeenCalledExactlyOnceWith({
            where: {
              id: scope.branchId,
              organizationId: scope.organizationId,
              active: true,
              receiptLayoutRevision: 4,
            },
            data: { receiptLayout: layout, receiptLayoutRevision: { increment: 1 } },
          });
          expect(create).toHaveBeenCalledExactlyOnceWith({
            data: expect.objectContaining({
              actorId: request.actorId,
              metadata: { oldRevision: 4, newRevision: 5 },
            }),
          });
        }
      }
      expect(request).toStrictEqual(before);
    }
  );
});
