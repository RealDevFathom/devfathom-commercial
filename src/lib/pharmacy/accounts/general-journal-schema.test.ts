import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import { normalizeVoucherDraft } from './general-journal';
import {
  JOURNAL_VOUCHER_MAX_LINE_MINOR,
  JOURNAL_VOUCHER_MAX_LINES,
  cancelJournalVoucherDraftSchema,
  createJournalVoucherDraftSchema,
  getJournalVoucherSchema,
  journalVoucherLineSchema,
  listJournalVouchersSchema,
  postJournalVoucherSchema,
  reverseJournalVoucherSchema,
  updateJournalVoucherDraftSchema,
} from './general-journal-schema';

const branch = { branchId: 'branch-test' };
const voucher = { ...branch, voucherId: 'voucher-test' };
const debit = { accountCode: 'OPERATING_EXPENSE', side: 'DEBIT', amountMinor: 101 };
const credit = { accountCode: 'MANUAL_NONTRADE_ACCRUAL', side: 'CREDIT', amountMinor: 101 };
const draft = {
  ...branch,
  reference: 'JV-1',
  purpose: 'NONTRADE_OPERATING_ACCRUAL',
  occurredAt: '2024-03-01T00:15:01.123+05:30',
  reason: 'Example accrual',
  evidenceReference: 'TEST-EVIDENCE',
  lines: [debit, credit],
};
const create = { ...draft, createKey: 'jv:create_1' };
const update = { ...draft, ...voucher, expectedVersion: 1 };
const cancel = { ...voucher, expectedVersion: 1, reason: 'Example cancellation' };
const post = { ...voucher, expectedVersion: 1, commandKey: 'jv:post_1' };
const reverse = {
  ...voucher,
  commandKey: 'jv:reverse_1',
  reason: 'Example correction',
  at: draft.occurredAt,
};

function refuses(schema: ZodType, input: unknown, path: (string | number)[]) {
  expect(schema.safeParse(input).error?.issues.map((issue) => issue.path)).toContainEqual(path);
}

describe('journal voucher wire contracts', () => {
  describe.each([
    { name: 'create', schema: createJournalVoucherDraftSchema, input: create },
    { name: 'update', schema: updateJournalVoucherDraftSchema, input: update },
    { name: 'cancel', schema: cancelJournalVoucherDraftSchema, input: cancel },
    { name: 'post', schema: postJournalVoucherSchema, input: post },
    { name: 'reverse', schema: reverseJournalVoucherSchema, input: reverse },
    { name: 'list', schema: listJournalVouchersSchema, input: branch },
    { name: 'get', schema: getJournalVoucherSchema, input: voucher },
  ])('$name', ({ schema, input }) => {
    it('accepts a trimmed branch ID at both length boundaries', () => {
      for (const branchId of ['b', 'b'.repeat(128)]) {
        expect(schema.parse({ ...input, branchId: ` ${branchId} ` })).toMatchObject({ branchId });
      }
    });

    it.each([undefined, null, 0, '', ' ', 'b'.repeat(129)])('refuses branch ID %j', (branchId) => {
      refuses(schema, { ...input, branchId }, ['branchId']);
    });

    it('does not accept caller-supplied organization scope or extra fields', () => {
      const result = schema.safeParse({ ...input, organizationId: 'org-test', extra: true });
      expect(result.error?.issues).toContainEqual(
        expect.objectContaining({ code: 'unrecognized_keys', keys: ['organizationId', 'extra'] })
      );
    });
  });

  it.each([
    { name: 'update', schema: updateJournalVoucherDraftSchema, input: update },
    { name: 'cancel', schema: cancelJournalVoucherDraftSchema, input: cancel },
    { name: 'post', schema: postJournalVoucherSchema, input: post },
    { name: 'reverse', schema: reverseJournalVoucherSchema, input: reverse },
    { name: 'get', schema: getJournalVoucherSchema, input: voucher },
  ])('$name requires a trimmed 1–128 character voucher ID', ({ schema, input }) => {
    for (const voucherId of ['v', 'v'.repeat(128)]) {
      expect(schema.parse({ ...input, voucherId: ` ${voucherId} ` })).toMatchObject({ voucherId });
    }
    for (const voucherId of [undefined, null, 0, '', ' ', 'v'.repeat(129)]) {
      refuses(schema, { ...input, voucherId }, ['voucherId']);
    }
  });

  it.each([
    { name: 'create', schema: createJournalVoucherDraftSchema, input: create, field: 'createKey' },
    { name: 'post', schema: postJournalVoucherSchema, input: post, field: 'commandKey' },
    { name: 'reverse', schema: reverseJournalVoucherSchema, input: reverse, field: 'commandKey' },
  ])('$name accepts only trimmed 8–128 character command keys', ({ schema, input, field }) => {
    for (const key of ['Ab1:_-CD', 'k'.repeat(128)]) {
      expect(schema.parse({ ...input, [field]: ` ${key} ` })).toMatchObject({ [field]: key });
    }
    for (const key of [undefined, null, ' ', 'key1234', 'k'.repeat(129), 'key 1234', 'key/1234']) {
      refuses(schema, { ...input, [field]: key }, [field]);
    }
  });

  it.each([
    { name: 'update', schema: updateJournalVoucherDraftSchema, input: update },
    { name: 'cancel', schema: cancelJournalVoucherDraftSchema, input: cancel },
    { name: 'post', schema: postJournalVoucherSchema, input: post },
  ])('$name requires an integer version from 1 through 1,000,000', ({ schema, input }) => {
    for (const expectedVersion of [1, 1_000_000]) {
      expect(schema.parse({ ...input, expectedVersion })).toMatchObject({ expectedVersion });
    }
    for (const expectedVersion of [undefined, null, 0, -1, 1.5, 1_000_001, '1']) {
      refuses(schema, { ...input, expectedVersion }, ['expectedVersion']);
    }
  });

  it.each([
    {
      name: 'create',
      schema: createJournalVoucherDraftSchema,
      input: create,
      field: 'reference',
      max: 80,
    },
    {
      name: 'create',
      schema: createJournalVoucherDraftSchema,
      input: create,
      field: 'reason',
      max: 500,
    },
    {
      name: 'create',
      schema: createJournalVoucherDraftSchema,
      input: create,
      field: 'evidenceReference',
      max: 160,
    },
    {
      name: 'update',
      schema: updateJournalVoucherDraftSchema,
      input: update,
      field: 'reference',
      max: 80,
    },
    {
      name: 'update',
      schema: updateJournalVoucherDraftSchema,
      input: update,
      field: 'reason',
      max: 500,
    },
    {
      name: 'update',
      schema: updateJournalVoucherDraftSchema,
      input: update,
      field: 'evidenceReference',
      max: 160,
    },
    {
      name: 'cancel',
      schema: cancelJournalVoucherDraftSchema,
      input: cancel,
      field: 'reason',
      max: 500,
    },
    {
      name: 'reverse',
      schema: reverseJournalVoucherSchema,
      input: reverse,
      field: 'reason',
      max: 500,
    },
  ])('$name bounds and trims $field', ({ schema, input, field, max }) => {
    for (const value of ['x', 'x'.repeat(max)]) {
      expect(schema.parse({ ...input, [field]: ` ${value} ` })).toMatchObject({ [field]: value });
    }
    for (const value of [undefined, null, '', ' ', 'x'.repeat(max + 1)]) {
      refuses(schema, { ...input, [field]: value }, [field]);
    }
  });

  describe.each([
    { name: 'create', schema: createJournalVoucherDraftSchema, input: create },
    { name: 'update', schema: updateJournalVoucherDraftSchema, input: update },
  ])('$name draft fields', ({ schema, input }) => {
    it('preserves a balanced draft, defaults only currency, and rejects unsupported enum values', () => {
      expect(schema.parse(input)).toEqual({ ...input, currency: 'PKR' });
      expect(schema.parse({ ...input, currency: 'USD' })).toEqual({ ...input, currency: 'USD' });
      for (const currency of ['EUR', 'usd', '', null])
        refuses(schema, { ...input, currency }, ['currency']);
      for (const purpose of ['TRADE_EXPENSE', '', null, undefined])
        refuses(schema, { ...input, purpose }, ['purpose']);
    });

    it('accepts one or two wire lines and reports a malformed nested line at its index', () => {
      expect(JOURNAL_VOUCHER_MAX_LINES).toBe(2);
      expect(schema.parse({ ...input, lines: [debit] })).toMatchObject({ lines: [debit] });
      expect(schema.parse({ ...input, lines: [debit, credit] })).toMatchObject({
        lines: [debit, credit],
      });
      for (const lines of [undefined, null, [], [debit, credit, debit]]) {
        refuses(schema, { ...input, lines }, ['lines']);
      }
      refuses(schema, { ...input, lines: [debit, { ...credit, amountMinor: 0 }] }, [
        'lines',
        1,
        'amountMinor',
      ]);
      refuses(schema, { ...input, lines: [debit, { ...credit, branchId: branch.branchId }] }, [
        'lines',
        1,
      ]);
    });
  });

  it.each([
    { name: 'create', schema: createJournalVoucherDraftSchema, input: create, field: 'occurredAt' },
    { name: 'update', schema: updateJournalVoucherDraftSchema, input: update, field: 'occurredAt' },
    { name: 'reverse', schema: reverseJournalVoucherSchema, input: reverse, field: 'at' },
  ])(
    '$name preserves ISO instants with a UTC marker or explicit offset',
    ({ schema, input, field }) => {
      for (const value of [
        draft.occurredAt,
        '2024-02-29T18:45:01.123Z',
        '2024-02-29T14:45:01.123-04:00',
      ]) {
        expect(schema.parse({ ...input, [field]: value })).toMatchObject({ [field]: value });
      }
      for (const value of [
        undefined,
        '',
        '2024-02-29',
        '2024-02-29T18:45:01',
        '2024-02-29T18:45:01+24:00',
        '2023-02-29T18:45:01Z',
      ]) {
        refuses(schema, { ...input, [field]: value }, [field]);
      }
    }
  );

  it('hands the maximum balanced amount and offset instant to the domain exactly', () => {
    const lines = [credit, debit].map((line) => ({ ...line, amountMinor: 999_999_999 }));
    const normalized = normalizeVoucherDraft(
      createJournalVoucherDraftSchema.parse({ ...create, lines }),
      new Date('2024-03-01T00:00:00Z')
    );
    expect(normalized).toMatchObject({
      amountMinor: 999_999_999,
      occurredAt: new Date('2024-02-29T18:45:01.123Z'),
      lines: [
        { ...debit, amountMinor: 999_999_999, lineNumber: 1 },
        { ...credit, amountMinor: 999_999_999, lineNumber: 2 },
      ],
    });
  });

  it('defaults list size to 50 and accepts all statuses at both size limits', () => {
    expect(listJournalVouchersSchema.parse(branch)).toEqual({ ...branch, take: 50 });
    for (const take of [1, 100]) {
      for (const status of ['DRAFT', 'CANCELLED', 'POSTED', 'REVERSED']) {
        expect(listJournalVouchersSchema.parse({ ...branch, take, status })).toEqual({
          ...branch,
          take,
          status,
        });
      }
    }
    for (const take of [0, -1, 1.5, 101, '1', null]) {
      refuses(listJournalVouchersSchema, { ...branch, take }, ['take']);
    }
    for (const status of ['', 'posted', 'APPROVED', null]) {
      refuses(listJournalVouchersSchema, { ...branch, status }, ['status']);
    }
  });
});

describe('journal voucher line wire contract', () => {
  it('preserves both sides and requires no memo', () => {
    expect(journalVoucherLineSchema.parse(debit)).toEqual(debit);
    expect(journalVoucherLineSchema.parse(credit)).toEqual(credit);
    for (const side of [undefined, null, '', 'debit', 'TRANSFER']) {
      refuses(journalVoucherLineSchema, { ...debit, side }, ['side']);
    }
  });

  it('trims and bounds the account code and optional memo', () => {
    for (const accountCode of ['A', 'A'.repeat(64)]) {
      expect(
        journalVoucherLineSchema.parse({ ...debit, accountCode: ` ${accountCode} ` }).accountCode
      ).toBe(accountCode);
    }
    for (const accountCode of [undefined, null, '', ' ', 'A'.repeat(65)]) {
      refuses(journalVoucherLineSchema, { ...debit, accountCode }, ['accountCode']);
    }
    for (const memo of ['', 'm'.repeat(240)]) {
      expect(journalVoucherLineSchema.parse({ ...debit, memo: ` ${memo} ` }).memo).toBe(memo);
    }
    for (const memo of [null, 0, 'm'.repeat(241)]) {
      refuses(journalVoucherLineSchema, { ...debit, memo }, ['memo']);
    }
    refuses(journalVoucherLineSchema, { ...debit, lineNumber: 1 }, []);
  });

  it('keeps the exact positive integer limits with no coercion or rounding', () => {
    expect(JOURNAL_VOUCHER_MAX_LINE_MINOR).toBe(999_999_999);
    for (const amountMinor of [1, 101, 999_999_999]) {
      expect(journalVoucherLineSchema.parse({ ...debit, amountMinor }).amountMinor).toBe(
        amountMinor
      );
    }
    for (const amountMinor of [
      undefined,
      0,
      -1,
      1.01,
      1_000_000_000,
      Infinity,
      NaN,
      '',
      '101',
      null,
    ]) {
      refuses(journalVoucherLineSchema, { ...debit, amountMinor }, ['amountMinor']);
    }
  });
});
