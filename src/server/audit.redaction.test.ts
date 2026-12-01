import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { diffChanges, toAuditJson } from './audit';

/**
 * Audit input is captured before the resolver runs, so a refused or invalid request is
 * recorded too. Free text, personal identifiers and file payloads must never reach
 * `audit_logs.input` (or `changes`, `result`, `metadata`); ids, amounts and enums stay.
 */
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const text = (value: string) => ({ redacted: 'text', length: value.length, sha256: sha256(value) });
const personal = (value: string) => ({ redacted: 'personal', length: value.length });
const file = (base64: string) => {
  const bytes = Buffer.from(base64, 'base64');
  return { redacted: 'file', bytes: bytes.length, sha256: sha256(bytes) };
};

const CSV = Buffer.from('sku,qty\nPANADOL-500,10\nAMOXIL-250,4\n').toString('base64');
const PNG = Buffer.alloc(9_000, 7).toString('base64');

describe('toAuditJson redaction table', () => {
  const cases: Array<{ name: string; input: unknown; expected: unknown }> = [
    {
      name: 'secrets keep the existing [REDACTED] marker',
      input: { password: 'synthetic-pass', approvalPin: '2468', resolutionReason: 'card 4242' },
      expected: {
        password: '[REDACTED]',
        approvalPin: '[REDACTED]',
        resolutionReason: '[REDACTED]',
      },
    },
    {
      name: 'free-text keys store a length and a hash, never the text',
      input: {
        reason: 'Patient said the tablets made her dizzy',
        note: 'left at the counter',
        notes: 'synthetic note',
        content: 'Hello team',
        body: 'Dear customer',
        subject: 'Your refill',
        text: 'clinical text',
        description: 'Broken strip found in carton',
        directions: 'Take one tablet twice daily after meals',
        instructions: 'Keep refrigerated',
        message: 'Your order is ready',
        voidReason: 'Customer changed their mind',
        clinicalNotes: 'Allergic to penicillin',
      },
      expected: {
        reason: text('Patient said the tablets made her dizzy'),
        note: text('left at the counter'),
        notes: text('synthetic note'),
        content: text('Hello team'),
        body: text('Dear customer'),
        subject: text('Your refill'),
        text: text('clinical text'),
        description: text('Broken strip found in carton'),
        directions: text('Take one tablet twice daily after meals'),
        instructions: text('Keep refrigerated'),
        message: text('Your order is ready'),
        voidReason: text('Customer changed their mind'),
        clinicalNotes: text('Allergic to penicillin'),
      },
    },
    {
      name: 'personal identifiers store only a length',
      input: {
        phone: '+923001234567',
        customerPhone: '03001234567',
        email: 'patient@example.test',
        cnic: '35202-1234567-1',
        address: '12 Mall Road, Lahore',
        deliveryAddress: '3 Canal View',
        patientName: 'Synthetic Patient',
        dateOfBirth: '1990-01-01',
      },
      expected: {
        phone: personal('+923001234567'),
        customerPhone: personal('03001234567'),
        email: personal('patient@example.test'),
        cnic: personal('35202-1234567-1'),
        address: personal('12 Mall Road, Lahore'),
        deliveryAddress: personal('3 Canal View'),
        patientName: personal('Synthetic Patient'),
        dateOfBirth: personal('1990-01-01'),
      },
    },
    {
      name: 'ids, amounts, enums, flags and unrelated keys stay useful',
      input: {
        saleId: 'sale_1',
        customerId: 'cust_1',
        emailVerified: true,
        phoneId: 'phone_1',
        amountMinor: 3000,
        kind: 'PAYMENT',
        reason: 'EXPIRED',
        contextKey: 'counter',
        fileName: 'opening-stock.csv',
        name: 'Panadol 500mg',
        shippingAddress: 'Supplier warehouse, Plot 4',
      },
      expected: {
        saleId: 'sale_1',
        customerId: 'cust_1',
        emailVerified: true,
        phoneId: 'phone_1',
        amountMinor: 3000,
        kind: 'PAYMENT',
        reason: 'EXPIRED',
        contextKey: 'counter',
        fileName: 'opening-stock.csv',
        name: 'Panadol 500mg',
        shippingAddress: 'Supplier warehouse, Plot 4',
      },
    },
    {
      name: 'file payloads become {fileName, bytes, sha256}',
      input: { fileName: 'opening-stock.csv', content: CSV, branchId: 'br_1' },
      expected: { fileName: 'opening-stock.csv', content: file(CSV), branchId: 'br_1' },
    },
    {
      name: 'a dataBase64 key is a file payload whatever its length',
      input: { fileName: 'rx.png', mimeType: 'image/png', dataBase64: 'iVBORw0K' },
      expected: { fileName: 'rx.png', mimeType: 'image/png', dataBase64: file('iVBORw0K') },
    },
    {
      name: 'a long base64 string or a data URL under any key is a file payload',
      input: { photo: PNG, preview: `data:image/png;base64,${CSV}` },
      expected: { photo: file(PNG), preview: file(CSV) },
    },
    {
      name: 'nested objects and arrays are redacted at every level',
      input: {
        lines: [
          { medicineId: 'med_1', quantity: 2, note: 'split strip' },
          { medicineId: 'med_2', quantity: 1 },
        ],
        customer: {
          id: 'cust_1',
          phone: '03001234567',
          address: { line: '12 Mall Road', city: 'Lahore' },
        },
        attachments: [{ fileName: 'a.pdf', dataBase64: CSV }],
      },
      expected: {
        lines: [
          { medicineId: 'med_1', quantity: 2, note: text('split strip') },
          { medicineId: 'med_2', quantity: 1 },
        ],
        customer: {
          id: 'cust_1',
          phone: personal('03001234567'),
          address: { line: personal('12 Mall Road'), city: personal('Lahore') },
        },
        attachments: [{ fileName: 'a.pdf', dataBase64: file(CSV) }],
      },
    },
    {
      name: 'arrays of free text under a free-text key are redacted item by item',
      input: { notes: ['first note', 'second note'], reasonCount: 2 },
      expected: { notes: [text('first note'), text('second note')], reasonCount: 2 },
    },
    {
      name: 'a diff of a free-text field keeps neither side',
      input: { notes: { before: 'old note', after: 'new note' } },
      expected: { notes: { before: text('old note'), after: text('new note') } },
    },
  ];

  it.each(cases)('$name', ({ input, expected }) => {
    expect(toAuditJson(input)).toEqual(expected);
  });

  it('is idempotent: a summary already written is kept as it is', () => {
    const once = toAuditJson({
      notes: 'first note',
      phone: '03001234567',
      upload: { fileName: 'stock.csv', content: CSV },
    });
    expect(toAuditJson(once)).toEqual(once);
    expect(toAuditJson(toAuditJson(once))).toEqual(once);
  });

  it('a diffChanges result serialised again keeps the summary of the original text', () => {
    const changes = diffChanges({ notes: 'old note' }, { notes: 'new note' }, ['notes']);
    expect(toAuditJson(changes)).toEqual({
      notes: { before: text('old note'), after: text('new note') },
    });
  });

  it('a forged summary in the request cannot carry text past redaction', () => {
    const forged = {
      reason: { redacted: 'text', length: 5, sha256: 'Patient said she was dizzy' },
      phone: { redacted: 'personal', length: 11, note: '03001234567' },
      notes: { redacted: 'file', bytes: 4, sha256: 'a'.repeat(64), extra: 'raw text' },
    };
    const stored = JSON.stringify(toAuditJson(forged));
    for (const raw of ['dizzy', '03001234567', 'raw text']) expect(stored).not.toContain(raw);
  });

  it('never stores the original free text, identifiers or file bytes anywhere', () => {
    const stored = JSON.stringify(
      toAuditJson({
        reason: 'Patient said the tablets made her dizzy',
        phone: '+923001234567',
        cnic: '35202-1234567-1',
        upload: { fileName: 'stock.csv', content: CSV },
      })
    );
    for (const secret of ['dizzy', '923001234567', '35202', CSV.slice(0, 24)])
      expect(stored).not.toContain(secret);
  });
});
