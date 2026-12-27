import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { diffChanges, recordTrpcAudit, toAuditJson } from './audit';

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
      name: 'missing prescription reasons stay private even in uppercase',
      input: { missingPrescriptionReason: 'OTC' },
      expected: { missingPrescriptionReason: '[REDACTED]' },
    },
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
    {
      name: 'pharmacySales.linkCustomer keeps ids, not the name or phone digits',
      input: {
        branchId: 'br_1',
        saleId: 'sale_1',
        patientId: 'pat_1',
        displayName: 'Synthetic Patient',
        phoneLast4: '4567',
      },
      expected: {
        branchId: 'br_1',
        saleId: 'sale_1',
        patientId: 'pat_1',
        displayName: personal('Synthetic Patient'),
        phoneLast4: personal('4567'),
      },
    },
    {
      name: 'pharmacySales.khataSignup keeps neither the name nor the phone',
      input: {
        branchId: 'br_1',
        saleId: 'sale_1',
        displayName: 'Synthetic Patient',
        phone: '+92 300 1234567',
        consentGranted: true,
      },
      expected: {
        branchId: 'br_1',
        saleId: 'sale_1',
        displayName: personal('Synthetic Patient'),
        phone: personal('+92 300 1234567'),
        consentGranted: true,
      },
    },
    {
      name: 'pharmacyOrdering.place keeps the order shape, not the delivery address',
      input: {
        branchId: 'br_1',
        fulfillment: 'DELIVER',
        intendedPaymentMethod: 'CASH',
        addressLine: '12 Mall Road',
        city: 'Lahore',
        deliveryInstructions: 'Ring twice, ask for the patient',
        lines: [{ medicineId: 'med_1', quantity: 2 }],
      },
      expected: {
        branchId: 'br_1',
        fulfillment: 'DELIVER',
        intendedPaymentMethod: 'CASH',
        addressLine: personal('12 Mall Road'),
        city: personal('Lahore'),
        deliveryInstructions: text('Ring twice, ask for the patient'),
        lines: [{ medicineId: 'med_1', quantity: 2 }],
      },
    },
    {
      name: 'email.sendMessage keeps the mailbox, not recipients, subject or body',
      input: {
        mailboxId: 'mbx_1',
        to: ['patient@example.test'],
        cc: ['family@example.test'],
        bcc: ['audit@example.test'],
        subject: 'Your refill',
        html: '<p>Dear patient</p>',
      },
      expected: {
        mailboxId: 'mbx_1',
        to: [personal('patient@example.test')],
        cc: [personal('family@example.test')],
        bcc: [personal('audit@example.test')],
        subject: text('Your refill'),
        html: text('<p>Dear patient</p>'),
      },
    },
    {
      name: 'names and address parts are personal in any form',
      input: {
        fullName: 'Synthetic Patient',
        firstName: 'Synthetic',
        lastName: 'Patient',
        addressLine1: '12 Mall Road',
        addressLine2: 'Flat 3',
        street: 'Mall Road',
        postalCode: '54000',
        patient: { id: 'pat_1', name: 'Synthetic Patient' },
        member: { name: 'Synthetic Member', email: 'm@example.test' },
      },
      expected: {
        fullName: personal('Synthetic Patient'),
        firstName: personal('Synthetic'),
        lastName: personal('Patient'),
        addressLine1: personal('12 Mall Road'),
        addressLine2: personal('Flat 3'),
        street: personal('Mall Road'),
        postalCode: personal('54000'),
        patient: { id: 'pat_1', name: personal('Synthetic Patient') },
        member: { name: personal('Synthetic Member'), email: personal('m@example.test') },
      },
    },
    {
      name: "a city is personal next to a person's details or when its key says whose it is",
      input: {
        deliveryCity: 'Lahore',
        customer: { city: 'Lahore' },
        contact: { name: 'Synthetic Contact', city: 'Multan', phone: '03001234567' },
      },
      expected: {
        deliveryCity: personal('Lahore'),
        customer: { city: personal('Lahore') },
        contact: {
          name: personal('Synthetic Contact'),
          city: personal('Multan'),
          phone: personal('03001234567'),
        },
      },
    },
    {
      name: "a property's or branch's own name and city stay readable",
      input: { property: { name: 'Lakeside', city: 'Lahore' }, name: 'Main', city: 'Karachi' },
      expected: { property: { name: 'Lakeside', city: 'Lahore' }, name: 'Main', city: 'Karachi' },
    },
    {
      name: 'pharmacyCameras.revokeViewerGrant keeps the camera, not the stream grant',
      input: { cameraId: 'cam_1', grantId: 'grant_live_1', streamGrantToken: 'tok' },
      expected: { cameraId: 'cam_1', grantId: '[REDACTED]', streamGrantToken: '[REDACTED]' },
    },
    {
      name: 'a report date range named from/to stays readable',
      input: { from: '2026-11-01', to: '2026-11-30', branchId: 'br_1' },
      expected: { from: '2026-11-01', to: '2026-11-30', branchId: 'br_1' },
    },
  ];

  it.each(cases)('$name', ({ input, expected }) => {
    expect(toAuditJson(input)).toEqual(expected);
  });

  it('keeps the property update name and city readable alongside its redacted address', async () => {
    const create = vi.fn();
    const db = { auditLog: { create } } as unknown as ScopedDb;
    const input = {
      name: 'Fixture Inn',
      city: 'Fixture City',
      addressLine: 'Fixture street',
      customer: { name: 'Fixture Customer', phone: '00000000000' },
      reason: 'Fixture reason',
    };
    await recordTrpcAudit({
      ctx: { session: { user: { organizationId: 'fixture_org' } }, audit: { detail: {}, db } },
      path: 'hotelProperty.update',
      type: 'mutation',
      outcome: 'SUCCESS',
      input,
    });
    expect(create.mock.calls[0][0].data.input).toEqual({
      name: input.name,
      city: input.city,
      addressLine: personal(input.addressLine),
      customer: { name: personal(input.customer.name), phone: personal(input.customer.phone) },
      reason: text(input.reason),
    });
  });

  it.each([
    ['hotelProperty.update', 'FAILURE'],
    ['pharmacyOrdering.place', 'SUCCESS'],
  ] as const)('keeps personal fields redacted for %s with outcome %s', async (path, outcome) => {
    const create = vi.fn();
    const db = { auditLog: { create } } as unknown as ScopedDb;
    const input = { name: 'Fixture Name', city: 'Fixture City', addressLine: 'Fixture street' };
    await recordTrpcAudit({
      ctx: { session: { user: { organizationId: 'fixture_org' } }, audit: { detail: {}, db } },
      path,
      type: 'mutation',
      outcome,
      input,
    });
    expect(create.mock.calls[0][0].data.input).toEqual({
      name: personal(input.name),
      city: personal(input.city),
      addressLine: personal(input.addressLine),
    });
  });

  it('redacts a customer name, phone and free-text reason together', () => {
    const input = { name: 'Fixture Customer', phone: '00000000000', reason: 'Fixture reason' };
    expect(toAuditJson(input)).toEqual({
      name: personal(input.name),
      phone: personal(input.phone),
      reason: text(input.reason),
    });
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
