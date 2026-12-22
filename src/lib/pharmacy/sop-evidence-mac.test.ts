// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  classifyPharmacySopEvidenceName,
  hasPharmacySopEvidenceName,
  isPharmacySopCapturedEvidence,
  pharmacySopEvidenceFilename,
  type PharmacySopEvidenceIdentity,
} from './sop-evidence-mac';

vi.mock('node:crypto', { spy: true });

const uuid = '12345678-1234-4234-8123-123456789abc';
const secret = 'synthetic-sop-fixture-secret';
const identity = {
  organizationId: 'org-fixture',
  occurrenceId: 'occurrence-fixture',
  occurrenceStepId: 'step-fixture',
  contentHash: 'ab'.repeat(32),
  mimeType: 'image/jpeg; evidence=photo',
  uploaderStaffProfileId: 'staff-fixture',
} satisfies PharmacySopEvidenceIdentity;
const { organizationId, ...fields } = identity;
const jpgRef =
  '/api/files/pharmacy-sop-12345678-1234-4234-8123-123456789abc-af35ec8d69c88a3f9e71c8da48838694.jpg';
const legacyRow = { ...fields, storageRef: jpgRef };

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', secret);
  vi.mocked(randomUUID).mockReturnValue(uuid);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('legacy pharmacy SOP evidence names', () => {
  // Independently calculated v1 compatibility vectors with a synthetic secret and fixed UUID.
  // Both the writer and the reader must stay compatible with already stored evidence.
  it.each([
    ['jpg', 'image/jpeg', 'af35ec8d69c88a3f9e71c8da48838694'],
    ['png', 'image/png', '4506a161b3c0fa44cbd7b8284df43280'],
    ['webp', 'image/webp', '660eeeba935d5317e09842c72e52b212'],
  ] as const)('writes and reads a v1 %s name', (extension, baseType, digest) => {
    const mimeType = `${baseType}; evidence=photo`;
    const expected = `pharmacy-sop-${uuid}-${digest}.${extension}`;
    const row = { ...fields, mimeType, storageRef: `/api/files/${expected}` };

    expect(pharmacySopEvidenceFilename({ ...identity, mimeType }, extension)).toBe(expected);
    expect(hasPharmacySopEvidenceName(row.storageRef)).toBe(true);
    expect(isPharmacySopCapturedEvidence(row, organizationId)).toBe(true);
    expect(classifyPharmacySopEvidenceName(row, organizationId)).toBe('LEGACY_HMAC');
  });

  it('mints distinct names for repeated uploads of the same proof', () => {
    vi.mocked(randomUUID).mockReturnValueOnce('87654321-4321-4234-8123-abcdef123456');

    const first = pharmacySopEvidenceFilename(identity, 'jpg');
    const second = pharmacySopEvidenceFilename(identity, 'jpg');

    expect(first).not.toBe(second);
    for (const file of [first, second]) {
      expect(
        isPharmacySopCapturedEvidence(
          { ...fields, storageRef: `/api/files/${file}` },
          organizationId
        )
      ).toBe(true);
    }
  });

  it('normalizes surrounding whitespace and case on the hash, and whitespace on the secret', () => {
    const contentHash = `  ${identity.contentHash.toUpperCase()}  `;
    vi.stubEnv('AUTH_SECRET', `  ${secret}  `);

    expect(`/api/files/${pharmacySopEvidenceFilename({ ...identity, contentHash }, 'jpg')}`).toBe(
      jpgRef
    );
    expect(isPharmacySopCapturedEvidence({ ...legacyRow, contentHash }, organizationId)).toBe(true);
  });

  it('round-trips nullable step and uploader fields without treating them as an empty string', () => {
    const optional = { occurrenceStepId: null, uploaderStaffProfileId: null };
    const file = pharmacySopEvidenceFilename({ ...identity, ...optional }, 'jpg');
    const row = { ...fields, ...optional, storageRef: `/api/files/${file}` };

    expect(classifyPharmacySopEvidenceName(row, organizationId)).toBe('LEGACY_HMAC');
    expect(classifyPharmacySopEvidenceName({ ...row, occurrenceStepId: '' }, organizationId)).toBe(
      'UNCONFIRMED'
    );
    expect(
      classifyPharmacySopEvidenceName({ ...row, uploaderStaffProfileId: '' }, organizationId)
    ).toBe('UNCONFIRMED');
  });

  it.each([
    ['occurrenceId', 'other-occurrence'],
    ['occurrenceStepId', 'other-step'],
    ['contentHash', 'cd'.repeat(32)],
    ['mimeType', 'image/jpeg; evidence=signature'],
    ['uploaderStaffProfileId', 'other-staff'],
  ] as const)('refuses the name on a row with a different %s', (field, value) => {
    const row = { ...legacyRow, [field]: value };

    expect(isPharmacySopCapturedEvidence(row, organizationId)).toBe(false);
    expect(classifyPharmacySopEvidenceName(row, organizationId)).toBe('UNCONFIRMED');
  });

  it.each(['org-other', ''])('refuses the name for organization %j', (otherOrganizationId) => {
    expect(isPharmacySopCapturedEvidence(legacyRow, otherOrganizationId)).toBe(false);
    expect(classifyPharmacySopEvidenceName(legacyRow, otherOrganizationId)).toBe('UNCONFIRMED');
  });

  it('does not confirm evidence signed before a secret rotation', () => {
    vi.stubEnv('AUTH_SECRET', 'synthetic-replacement-secret');

    expect(hasPharmacySopEvidenceName(jpgRef)).toBe(true);
    expect(isPharmacySopCapturedEvidence(legacyRow, organizationId)).toBe(false);
    expect(classifyPharmacySopEvidenceName(legacyRow, organizationId)).toBe('UNCONFIRMED');
  });

  it.each([undefined, '', '   '])('fails closed when the signing secret is %j', (absentSecret) => {
    vi.stubEnv('AUTH_SECRET', absentSecret);

    expect(() => pharmacySopEvidenceFilename(identity, 'jpg')).toThrow(
      'AUTH_SECRET is required to capture pharmacy SOP proof.'
    );
    expect(hasPharmacySopEvidenceName(jpgRef)).toBe(true);
    expect(isPharmacySopCapturedEvidence(legacyRow, organizationId)).toBe(false);
    expect(classifyPharmacySopEvidenceName(legacyRow, organizationId)).toBe('UNCONFIRMED');
  });

  it.each([
    null,
    '',
    '/api/files/restaurant-proof.jpg',
    '/api/files/pharmacy-sop-fixture.jpg',
    '/api/files/pharmacy-sop-12345678-1234-4234-8123-123456789abc-af35ec8d69c88a3f9e71c8da48838694.gif',
  ])('treats %j as foreign, not as an unconfirmed pharmacy name', (storageRef) => {
    const row = { ...fields, storageRef };

    expect(hasPharmacySopEvidenceName(storageRef)).toBe(false);
    expect(isPharmacySopCapturedEvidence(row, organizationId)).toBe(false);
    expect(classifyPharmacySopEvidenceName(row, organizationId)).toBe('FOREIGN');
  });

  it('does not recognize an omitted storage reference', () => {
    expect(hasPharmacySopEvidenceName(undefined)).toBe(false);
  });
});
