// @vitest-environment node
import { describe, expect, it } from 'vitest';

import {
  SUPPLIER_ACCESS_HEADER,
  SUPPLIER_DOCUMENT_MAX_BYTES,
  SUPPLIER_DOCUMENT_MAX_MB,
  SUPPLIER_DOCUMENT_SIZE_MESSAGE,
  SUPPLIER_DOCUMENT_TOKEN_HEADER,
  SUPPLIER_DOCUMENT_TYPES,
  SUPPLIER_DOCUMENT_UPLOAD_URL,
} from './supplier-document-contract';
import { structuralSupplierFileScanner } from './supplier-file-scanner';

describe('supplier document upload contract', () => {
  it('publishes a binary 10 MB cap and a matching user-facing message', () => {
    expect(SUPPLIER_DOCUMENT_MAX_MB).toBe(10);
    expect(SUPPLIER_DOCUMENT_MAX_BYTES).toBe(10_485_760);
    expect(SUPPLIER_DOCUMENT_SIZE_MESSAGE).toBe('Choose a file of 10 MB or smaller.');
  });

  it('publishes only PDF, PNG and JPEG, not their aliases or additional formats', () => {
    expect(SUPPLIER_DOCUMENT_TYPES).toEqual(['application/pdf', 'image/png', 'image/jpeg']);
  });

  it('keeps the POST route and its two distinct header names stable', () => {
    const request = new Request(
      new URL(SUPPLIER_DOCUMENT_UPLOAD_URL, 'https://supplier.example.test'),
      {
        method: 'POST',
        headers: {
          [SUPPLIER_DOCUMENT_TOKEN_HEADER]: 'synthetic-test-token',
          [SUPPLIER_ACCESS_HEADER]: 'order-link',
        },
      }
    );
    expect(new URL(request.url).pathname).toBe('/api/pharmacy/supplier-documents/upload');
    expect(request.headers.get('x-devfathom-supplier-token')).toBe('synthetic-test-token');
    expect(request.headers.get('x-devfathom-supplier-access')).toBe('order-link');
  });

  it.each([
    [SUPPLIER_DOCUMENT_MAX_BYTES - 1, true],
    [SUPPLIER_DOCUMENT_MAX_BYTES, true],
    [SUPPLIER_DOCUMENT_MAX_BYTES + 1, false],
    [0, false],
  ] as const)(
    'applies the shared byte cap in the local scanner at %s bytes',
    async (size, allowed) => {
      const content = Buffer.alloc(size);
      if (size > 0) content.write('%PDF-1.7\n');
      const scan = structuralSupplierFileScanner.scan({
        content,
        declaredMimeType: SUPPLIER_DOCUMENT_TYPES[0],
      });
      if (allowed) {
        await expect(scan).resolves.toMatchObject({
          mode: 'STRUCTURAL',
          mimeType: 'application/pdf',
          byteSize: size,
        });
      } else {
        await expect(scan).rejects.toThrow('Supplier document size is outside the allowed range.');
      }
    }
  );
});
