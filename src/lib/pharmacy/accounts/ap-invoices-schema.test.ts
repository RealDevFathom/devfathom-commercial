import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import { parseAgingQuery } from '@/app/(app)/pharmacy/accounts/ap-aging/query';
import {
  AP_INVOICE_MAX_MINOR,
  AP_INVOICE_MAX_TERM_DAYS,
  AP_REVERSAL_PAGE_ROWS,
  apAgingSchema,
  apReversalCursorSchema,
  approveApCreditSetOffSchema,
  listApCreditSetOffsSchema,
  listApInvoicesSchema,
  payApInvoiceSchema,
  recordApInvoiceSchema,
  rejectApCreditSetOffSchema,
  requestApCreditSetOffSchema,
  reverseApCreditSetOffSchema,
  reverseApInvoiceSchema,
  reverseApSettlementSchema,
  searchApReversalsSchema,
} from './ap-invoices-schema';
import { normalizeApInvoice } from './ap-invoices';

const branch = { branchId: 'branch-test' };
const record = {
  ...branch,
  createKey: 'ap:create_1',
  reference: 'AP-1',
  payeeName: 'Example supplier',
  supplierInvoiceRef: 'SUP-1',
  invoiceDate: '2024-02-29',
  dueDate: '2024-03-01',
  amountMinor: 101,
  description: 'Example expense',
  evidenceReference: 'TEST-EVIDENCE',
};
const payment = {
  ...branch,
  invoiceId: 'invoice-test',
  commandKey: 'ap:pay_1',
  reference: 'PAY-1',
  amountMinor: 101,
  paidAt: '2024-03-01T00:15:01.123+05:30',
  fundingAccount: 'CASH',
};
const reversal = {
  ...branch,
  commandKey: 'ap:reverse_1',
  reason: 'Example correction',
  pin: '0123',
};
const setOff = { ...branch, setOffId: 'setoff-test' };
const request = {
  ...branch,
  invoiceId: payment.invoiceId,
  supplierCreditId: 'credit-test',
  requestKey: 'ap:request_1',
  amountMinor: 101,
};
const approve = { ...setOff, decisionKey: 'ap:approve_1', pin: '0123' };
const reject = { ...setOff, decisionKey: 'ap:reject_1', reason: reversal.reason };
const reverseCredit = { ...reversal, ...setOff };
const reverseInvoice = { ...reversal, invoiceId: payment.invoiceId };
const reverseSettlement = { ...reversal, settlementId: 'settlement-test' };
const aging = { ...branch, asOf: '2024-02-29' };
const cursor = { id: 'invoice-test', invoiceDate: '2024-02-29T00:00:00.000Z' };

const contracts = [
  { name: 'record', schema: recordApInvoiceSchema, input: record },
  { name: 'pay', schema: payApInvoiceSchema, input: payment },
  { name: 'reverse invoice', schema: reverseApInvoiceSchema, input: reverseInvoice },
  { name: 'reverse settlement', schema: reverseApSettlementSchema, input: reverseSettlement },
  { name: 'list invoices', schema: listApInvoicesSchema, input: branch },
  { name: 'reverse search', schema: searchApReversalsSchema, input: branch },
  { name: 'aging', schema: apAgingSchema, input: aging },
  { name: 'request credit set-off', schema: requestApCreditSetOffSchema, input: request },
  { name: 'approve credit set-off', schema: approveApCreditSetOffSchema, input: approve },
  { name: 'reject credit set-off', schema: rejectApCreditSetOffSchema, input: reject },
  { name: 'reverse credit set-off', schema: reverseApCreditSetOffSchema, input: reverseCredit },
  { name: 'list credit set-offs', schema: listApCreditSetOffsSchema, input: branch },
] satisfies { name: string; schema: ZodType; input: Record<string, unknown> }[];

function refuses(schema: ZodType, input: unknown, path: string[]) {
  const result = schema.safeParse(input);
  expect(result.error?.issues.map((issue) => issue.path)).toContainEqual(path);
}

describe('AP invoice wire contracts', () => {
  it('rejects the impossible day that the aging query can currently forward', () => {
    refuses(apAgingSchema, { ...branch, asOf: '2024-04-31' }, ['asOf']);
  });

  // The caller checks the text shape and date window, but does not verify the calendar day.
  it.fails('flags an impossible aging day before it is forwarded to the schema', () => {
    expect(
      parseAgingQuery(
        { branch: branch.branchId, asOf: '2024-04-31' },
        new Date('2024-05-02T12:00:00Z'),
        'UTC'
      )
    ).toMatchObject({ asOf: '2024-05-02', invalid: true });
  });

  describe.each(contracts)('$name', ({ schema, input }) => {
    it('accepts and trims a nonempty branch ID up to 128 characters', () => {
      const branchId = 'b'.repeat(128);
      expect(schema.parse({ ...input, branchId: ' b ' })).toMatchObject({ branchId: 'b' });
      expect(schema.parse({ ...input, branchId })).toMatchObject({ branchId });
    });

    it.each([undefined, null, 0, '', ' ', 'b'.repeat(129)])('refuses branch ID %j', (branchId) => {
      refuses(schema, { ...input, branchId }, ['branchId']);
    });

    it('refuses a caller-supplied organization scope and unexpected input', () => {
      const result = schema.safeParse({ ...input, organizationId: 'org-test', extra: true });
      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({ code: 'unrecognized_keys', keys: ['organizationId', 'extra'] })
      );
    });
  });

  describe.each([
    { name: 'record', schema: recordApInvoiceSchema, input: record },
    { name: 'pay', schema: payApInvoiceSchema, input: payment },
    { name: 'search', schema: searchApReversalsSchema, input: branch },
    { name: 'request set-off', schema: requestApCreditSetOffSchema, input: request },
  ])('$name amounts', ({ schema, input }) => {
    it.each([1, 101, 999_999_999])('preserves exactly %s minor units', (amountMinor) => {
      expect(schema.parse({ ...input, amountMinor })).toMatchObject({ amountMinor });
    });

    it.each([0, -1, 1.01, 1_000_000_000, Infinity, NaN, '', '101', null])(
      'refuses %j without rounding or coercion',
      (amountMinor) => refuses(schema, { ...input, amountMinor }, ['amountMinor'])
    );
  });

  describe.each([
    { label: 'record', schema: recordApInvoiceSchema, input: record, key: 'createKey' },
    { label: 'pay', schema: payApInvoiceSchema, input: payment, key: 'commandKey' },
    {
      label: 'reverse invoice',
      schema: reverseApInvoiceSchema,
      input: reverseInvoice,
      key: 'commandKey',
    },
    {
      label: 'reverse settlement',
      schema: reverseApSettlementSchema,
      input: reverseSettlement,
      key: 'commandKey',
    },
    {
      label: 'request set-off',
      schema: requestApCreditSetOffSchema,
      input: request,
      key: 'requestKey',
    },
    {
      label: 'approve set-off',
      schema: approveApCreditSetOffSchema,
      input: approve,
      key: 'decisionKey',
    },
    {
      label: 'reject set-off',
      schema: rejectApCreditSetOffSchema,
      input: reject,
      key: 'decisionKey',
    },
    {
      label: 'reverse set-off',
      schema: reverseApCreditSetOffSchema,
      input: reverseCredit,
      key: 'commandKey',
    },
  ])('$label command identity', ({ schema, input, key }) => {
    it('trims valid characters and allows the 8- and 128-character endpoints', () => {
      expect(schema.parse({ ...input, [key]: ' Ab1:_-CD ' })).toMatchObject({ [key]: 'Ab1:_-CD' });
      expect(schema.parse({ ...input, [key]: 'k'.repeat(128) })).toMatchObject({
        [key]: 'k'.repeat(128),
      });
    });

    it.each([undefined, ' ', 'key1234', 'k'.repeat(129), 'key 1234', 'key/1234'])(
      'refuses %j',
      (value) => refuses(schema, { ...input, [key]: value }, [key])
    );
  });

  describe.each([
    { schema: payApInvoiceSchema, input: payment, field: 'invoiceId' },
    { schema: reverseApInvoiceSchema, input: reverseInvoice, field: 'invoiceId' },
    { schema: reverseApSettlementSchema, input: reverseSettlement, field: 'settlementId' },
    { schema: requestApCreditSetOffSchema, input: request, field: 'invoiceId' },
    { schema: requestApCreditSetOffSchema, input: request, field: 'supplierCreditId' },
    { schema: approveApCreditSetOffSchema, input: approve, field: 'setOffId' },
    { schema: rejectApCreditSetOffSchema, input: reject, field: 'setOffId' },
    { schema: reverseApCreditSetOffSchema, input: reverseCredit, field: 'setOffId' },
  ])('$field on $input', ({ schema, input, field }) => {
    it('requires a trimmed 1–128 character ID', () => {
      for (const value of ['x', 'x'.repeat(128)]) {
        expect(schema.parse({ ...input, [field]: ` ${value} ` })).toMatchObject({ [field]: value });
      }
      for (const value of [undefined, null, '', ' ', 'x'.repeat(129)]) {
        refuses(schema, { ...input, [field]: value }, [field]);
      }
    });
  });

  it.each([
    { schema: recordApInvoiceSchema, input: record, field: 'reference', max: 80, required: true },
    { schema: recordApInvoiceSchema, input: record, field: 'payeeName', max: 160, required: true },
    {
      schema: recordApInvoiceSchema,
      input: record,
      field: 'supplierInvoiceRef',
      max: 80,
      required: true,
    },
    {
      schema: recordApInvoiceSchema,
      input: record,
      field: 'description',
      max: 500,
      required: true,
    },
    {
      schema: recordApInvoiceSchema,
      input: record,
      field: 'evidenceReference',
      max: 160,
      required: true,
    },
    { schema: payApInvoiceSchema, input: payment, field: 'reference', max: 80, required: true },
    {
      schema: payApInvoiceSchema,
      input: payment,
      field: 'bankReference',
      max: 160,
      required: false,
    },
    { schema: searchApReversalsSchema, input: branch, field: 'payee', max: 160, required: false },
    {
      schema: searchApReversalsSchema,
      input: branch,
      field: 'reference',
      max: 80,
      required: false,
    },
    { schema: apAgingSchema, input: aging, field: 'payeeFilter', max: 160, required: false },
    {
      schema: reverseApInvoiceSchema,
      input: reverseInvoice,
      field: 'reason',
      max: 500,
      required: true,
    },
    {
      schema: reverseApSettlementSchema,
      input: reverseSettlement,
      field: 'reason',
      max: 500,
      required: true,
    },
    {
      schema: rejectApCreditSetOffSchema,
      input: reject,
      field: 'reason',
      max: 500,
      required: true,
    },
    {
      schema: reverseApCreditSetOffSchema,
      input: reverseCredit,
      field: 'reason',
      max: 500,
      required: true,
    },
  ])('bounds and trims $field on $input', ({ schema, input, field, max, required }) => {
    for (const value of ['x', 'x'.repeat(max)]) {
      expect(schema.parse({ ...input, [field]: ` ${value} ` })).toMatchObject({ [field]: value });
    }
    for (const value of [null, '', '  ', 'x'.repeat(max + 1)]) {
      refuses(schema, { ...input, [field]: value }, [field]);
    }
    if (required) {
      refuses(schema, { ...input, [field]: undefined }, [field]);
    } else {
      expect(schema.parse({ ...input, [field]: undefined })).toMatchObject({ [field]: undefined });
    }
  });

  it('defaults invoice currency to PKR, accepts USD and refuses other currencies', () => {
    expect(recordApInvoiceSchema.parse(record)).toEqual({ ...record, currency: 'PKR' });
    expect(recordApInvoiceSchema.parse({ ...record, currency: 'USD' }).currency).toBe('USD');
    for (const currency of ['EUR', 'pkr', '', null]) {
      refuses(recordApInvoiceSchema, { ...record, currency }, ['currency']);
    }
  });

  it.each([
    { schema: recordApInvoiceSchema, input: record, field: 'invoiceDate', required: true },
    { schema: recordApInvoiceSchema, input: record, field: 'dueDate', required: true },
    { schema: apAgingSchema, input: aging, field: 'asOf', required: true },
    { schema: searchApReversalsSchema, input: branch, field: 'from', required: false },
    { schema: searchApReversalsSchema, input: branch, field: 'to', required: false },
  ])(
    'requires real calendar days for $field when supplied',
    ({ schema, input, field, required }) => {
      expect(schema.parse({ ...input, [field]: '2024-02-29' })).toMatchObject({
        [field]: '2024-02-29',
      });
      for (const value of [
        '',
        '2023-02-29',
        '2024-04-31',
        '2024-00-01',
        '2024-2-9',
        cursor.invoiceDate,
      ]) {
        refuses(schema, { ...input, [field]: value }, [field]);
      }
      if (required) refuses(schema, { ...input, [field]: undefined }, [field]);
    }
  );

  it('hands off the exact invoice term and amount boundaries to the domain without rounding', () => {
    expect(AP_INVOICE_MAX_MINOR).toBe(999_999_999);
    expect(AP_INVOICE_MAX_TERM_DAYS).toBe(3_650);
    const now = new Date('2024-03-01T00:00:00Z');
    const invoiceDate = new Date('2024-02-29T00:00:00Z');
    const termEnd = new Date(invoiceDate.getTime() + 3_650 * 86_400_000);
    const pastTermEnd = new Date(termEnd.getTime() + 86_400_000);
    const normalizeWithDue = (dueDate: Date) =>
      normalizeApInvoice(
        recordApInvoiceSchema.parse({
          ...record,
          amountMinor: 999_999_999,
          dueDate: dueDate.toISOString().slice(0, 10),
        }),
        now
      );

    expect(normalizeWithDue(invoiceDate)).toMatchObject({ invoiceDate, dueDate: invoiceDate });
    expect(normalizeWithDue(termEnd)).toMatchObject({ dueDate: termEnd, amountMinor: 999_999_999 });
    expect(() => normalizeWithDue(pastTermEnd)).toThrow(
      expect.objectContaining({ reason: 'INVALID_DATE' })
    );
  });

  it('accepts CASH and BANK, preserving the instant and trimming the optional bank reference', () => {
    expect(payApInvoiceSchema.parse(payment)).toEqual(payment);
    expect(
      payApInvoiceSchema.parse({
        ...payment,
        paidAt: '2024-02-29T18:45:01.123Z',
        fundingAccount: 'BANK',
        bankReference: '  REF-1  ',
      })
    ).toEqual({
      ...payment,
      paidAt: '2024-02-29T18:45:01.123Z',
      fundingAccount: 'BANK',
      bankReference: 'REF-1',
    });
    for (const fundingAccount of ['CARD', 'cash', '', null, undefined]) {
      refuses(payApInvoiceSchema, { ...payment, fundingAccount }, ['fundingAccount']);
    }
    for (const paidAt of [
      undefined,
      '',
      '2024-03-01',
      '2024-03-01T00:15:01',
      '2024-03-01T00:15:01+05:60',
      '2023-02-29T00:15:01Z',
    ]) {
      refuses(payApInvoiceSchema, { ...payment, paidAt }, ['paidAt']);
    }
  });

  it.each([
    { name: 'reverse invoice', schema: reverseApInvoiceSchema, input: reverseInvoice },
    { name: 'reverse settlement', schema: reverseApSettlementSchema, input: reverseSettlement },
    { name: 'approve set-off', schema: approveApCreditSetOffSchema, input: approve },
    { name: 'reverse set-off', schema: reverseApCreditSetOffSchema, input: reverseCredit },
  ])(
    '$name keeps PIN leading zeroes and refuses malformed PINs and client dates',
    ({ schema, input }) => {
      for (const pin of ['0123', '01234567']) {
        expect(schema.parse({ ...input, pin })).toEqual({ ...input, pin });
      }
      for (const pin of [undefined, '', '012', '012345678', '012a', ' 0123', 1234]) {
        refuses(schema, { ...input, pin }, ['pin']);
      }
      refuses(schema, { ...input, at: cursor.invoiceDate }, []);
    }
  );

  it('allows an omitted or blank set-off note, but bounds the trimmed text', () => {
    expect(requestApCreditSetOffSchema.parse(request)).toEqual(request);
    expect(requestApCreditSetOffSchema.parse({ ...request, note: ' ' }).note).toBe('');
    expect(
      requestApCreditSetOffSchema.parse({ ...request, note: ` ${'n'.repeat(500)} ` }).note
    ).toBe('n'.repeat(500));
    for (const note of [null, 0, 'n'.repeat(501)]) {
      refuses(requestApCreditSetOffSchema, { ...request, note }, ['note']);
    }
  });

  it.each([
    { schema: listApInvoicesSchema, statuses: ['POSTED', 'REVERSED'] },
    {
      schema: listApCreditSetOffsSchema,
      statuses: ['PENDING', 'APPROVED', 'REJECTED', 'REVERSED'],
    },
  ])(
    'defaults to 50 results and validates page size and statuses $statuses',
    ({ schema, statuses }) => {
      expect(schema.parse(branch)).toEqual({ ...branch, take: 50 });
      for (const take of [1, 100]) {
        for (const status of statuses) {
          expect(schema.parse({ ...branch, take, status })).toEqual({ ...branch, take, status });
        }
      }
      for (const take of [0, -1, 1.5, 101, '1', null])
        refuses(schema, { ...branch, take }, ['take']);
      for (const status of ['', 'posted', 'CANCELLED', null])
        refuses(schema, { ...branch, status }, ['status']);
    }
  );

  it('accepts an unfiltered search, equal endpoints, open ranges and either cursor direction', () => {
    expect(AP_REVERSAL_PAGE_ROWS).toBe(25);
    expect(searchApReversalsSchema.parse(branch)).toEqual(branch);
    expect(searchApReversalsSchema.parse({ ...branch, from: '2024-02-29' })).toEqual({
      ...branch,
      from: '2024-02-29',
    });
    expect(searchApReversalsSchema.parse({ ...branch, to: '2024-02-29' })).toEqual({
      ...branch,
      to: '2024-02-29',
    });
    for (const direction of ['older', 'newer']) {
      const input = { ...branch, from: '2024-02-29', to: '2024-02-29', [direction]: cursor };
      expect(searchApReversalsSchema.parse(input)).toEqual(input);
    }
  });

  it('rejects an inverted range and simultaneous cursor directions at their respective fields', () => {
    refuses(searchApReversalsSchema, { ...branch, from: '2024-03-01', to: '2024-02-29' }, ['to']);
    refuses(searchApReversalsSchema, { ...branch, older: cursor, newer: cursor }, ['newer']);
  });

  it('requires the cursor to contain a UTC instant and a bounded ID, with no extra fields', () => {
    const id = 'i'.repeat(128);
    expect(apReversalCursorSchema.parse({ ...cursor, id: ` ${id} ` })).toEqual({ ...cursor, id });
    expect(apReversalCursorSchema.parse({ ...cursor, id: 'i' })).toEqual({ ...cursor, id: 'i' });
    for (const invalidId of [undefined, null, ' ', 'i'.repeat(129)]) {
      refuses(apReversalCursorSchema, { ...cursor, id: invalidId }, ['id']);
    }
    for (const invoiceDate of [
      undefined,
      '',
      '2024-02-29',
      '2024-02-29T00:00:00+00:00',
      '2023-02-29T00:00:00Z',
    ]) {
      refuses(apReversalCursorSchema, { ...cursor, invoiceDate }, ['invoiceDate']);
      refuses(searchApReversalsSchema, { ...branch, older: { ...cursor, invoiceDate } }, [
        'older',
        'invoiceDate',
      ]);
    }
    refuses(searchApReversalsSchema, { ...branch, newer: { ...cursor, offset: 1 } }, ['newer']);
  });
});
