// @vitest-environment node
/**
 * R2.8 / R1.4 — consent versions are numbered per (purpose, channel), so a
 * channel-agnostic answer must not compare version numbers across channels.
 * The newest decision per channel counts, and a refusal on any channel newer
 * than the newest grant wins. Runs under the restricted RLS role; skipped
 * unless TEST_DATABASE_URL is set.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { db } from '@/lib/db';
import { withPlatformDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import { hasEffectiveConsent, writePatientConsent } from './consent-writer';
import { readCounterPatientPanel } from './counter-prescriptions';
import { hasLoyaltyEarningConsent } from './loyalty-program';

const url = process.env.TEST_DATABASE_URL;
const describeDatabase = url ? describe : describe.skip;
const t0 = new Date('2026-11-01T12:00:00.000Z');
const at = (minutes: number) => new Date(+t0 + minutes * 60_000);

type Decision = {
  purpose: 'LOYALTY' | 'DISPENSING';
  channel: 'WHATSAPP' | 'IN_PERSON';
  granted: boolean;
  at: Date;
};

async function fixture(history: Decision[]) {
  const organizationId = `consent_test_${randomUUID()}`;
  return withTenantDb(organizationId, async (tx) => {
    await tx.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: 'Synthetic consent tests',
        displayName: 'Synthetic consent tests',
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        deploymentMode: 'SHARED',
      },
    });
    const patient = await tx.pharmacyPatient.create({
      data: { organizationId, displayName: 'Synthetic consent fixture', phone: '+923001234567' },
    });
    const customer = await tx.pharmacyCustomer.create({
      data: { organizationId, patientId: patient.id, displayName: 'Synthetic consent fixture' },
    });
    for (const { at: when, ...decision } of history)
      await writePatientConsent(
        tx,
        organizationId,
        'synthetic-staff',
        { patientId: patient.id, ...decision },
        when
      );
    return { organizationId, patientId: patient.id, customerId: customer.id };
  });
}

// WhatsApp v1 grant, v2 stop, v3 re-grant: version 3 on one channel.
const whatsapp = (purpose: Decision['purpose']): Decision[] => [
  { purpose, channel: 'WHATSAPP', granted: true, at: at(1) },
  { purpose, channel: 'WHATSAPP', granted: false, at: at(2) },
  { purpose, channel: 'WHATSAPP', granted: true, at: at(3) },
];

describeDatabase('channel-agnostic consent reads under PostgreSQL RLS', () => {
  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', url);
    await assertRlsEnforcingRole(withPlatformDb);
  });

  afterAll(async () => {
    await db.$disconnect();
    vi.unstubAllEnvs();
  });

  it.each([
    { name: 'the re-grant alone', extra: [], expected: true },
    {
      name: 'a newer in-person refusal (version 1 on its channel)',
      extra: [{ channel: 'IN_PERSON', granted: false, at: at(4) }],
      expected: false,
    },
    {
      name: 'an older in-person refusal',
      extra: [{ channel: 'IN_PERSON', granted: false, at: at(2.5) }],
      expected: true,
    },
    {
      name: 'a newer in-person refusal later re-granted in person',
      extra: [
        { channel: 'IN_PERSON', granted: false, at: at(4) },
        { channel: 'IN_PERSON', granted: true, at: at(5) },
      ],
      expected: true,
    },
  ] as const)(
    'loyalty earning after WhatsApp v3 re-grant and $name',
    async ({ extra, expected }) => {
      const { organizationId, customerId } = await fixture([
        ...whatsapp('LOYALTY'),
        ...extra.map((decision) => ({ ...decision, purpose: 'LOYALTY' as const })),
      ]);
      await expect(
        withTenantDb(organizationId, (tx) =>
          hasLoyaltyEarningConsent(tx, organizationId, customerId)
        )
      ).resolves.toBe(expected);
    }
  );

  it('applies the same rule to dispensing and keeps purposes apart', async () => {
    const { organizationId, patientId } = await fixture([
      ...whatsapp('DISPENSING'),
      { purpose: 'DISPENSING', channel: 'IN_PERSON', granted: false, at: at(4) },
      { purpose: 'LOYALTY', channel: 'IN_PERSON', granted: true, at: at(6) },
    ]);
    await withTenantDb(organizationId, async (tx) => {
      await expect(hasEffectiveConsent(tx, organizationId, patientId, 'DISPENSING')).resolves.toBe(
        false
      );
      // The counter Rx panel must not show consent the server dispensing gate refuses.
      expect(
        (await readCounterPatientPanel(tx, organizationId, patientId, at(10))).dispensingConsent
      ).toBe(false);
      await expect(hasEffectiveConsent(tx, organizationId, patientId, 'LOYALTY')).resolves.toBe(
        true
      );
      await expect(hasEffectiveConsent(tx, organizationId, patientId, 'MARKETING')).resolves.toBe(
        false
      );
    });
  });
});
