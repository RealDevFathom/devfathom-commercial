// @vitest-environment node
import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

import {
  deferOfflineCommand,
  pendingOfflineCommands,
  recordOfflineCommand,
  settleOfflineCommand,
} from './offline-command-log';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const describeWithDb = runtimeUrl ? describe : describe.skip;
const fixtureId = randomUUID();
const organizationId = `command-log-${fixtureId}`;
const otherOrganizationId = `other-command-log-${fixtureId}`;
const now = new Date('2027-01-04T12:00:00.000Z');
let tenancy: typeof import('@/lib/tenancy/scoped-db');

describeWithDb('offline command log through the restricted runtime role', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = runtimeUrl;
    tenancy = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(tenancy.withPlatformDb);
    await tenancy.withPlatformDb(
      (db) =>
        db.$executeRaw`
        INSERT INTO organizations (
          id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt"
        )
        SELECT id, id, id, id, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now()
        FROM unnest(ARRAY[${organizationId}, ${otherOrganizationId}]::text[]) AS id
      `
    );
  }, 180_000);

  async function counter(tenantId = organizationId) {
    const { enrollPharmacyCounter } = await import('./offline-devices');
    return tenancy.withTenantDb(tenantId, async (db) => {
      const branchId = randomUUID();
      const scope = { organizationId: tenantId, branchId, actorId: 'synthetic-operator' };
      await db.pharmacyBranch.create({
        data: {
          id: branchId,
          organizationId: tenantId,
          code: branchId,
          name: 'Synthetic branch',
          addressLine: 'Test Road',
          city: 'Lahore',
          provinceCode: 'PB',
        },
      });
      const { device } = await enrollPharmacyCounter(db, scope, { name: 'Synthetic counter' });
      return {
        scope,
        deviceId: device.id,
        command: (sequence: number) => ({
          deviceId: device.id,
          sequence,
          idempotencyKey: `synthetic-command-${sequence}`,
          action: 'CASH_OTC_SALE' as const,
          payload: {},
          // Clock skew must not influence FIFO ordering.
          clientOriginAt: new Date(now.getTime() - (sequence % 60) * 60_000),
        }),
      };
    });
  }

  it('lists only pending rows in sequence order, not client timestamp order', async () => {
    const { scope, deviceId, command } = await counter();
    await tenancy.withTenantDb(organizationId, async (db) => {
      const first = await recordOfflineCommand(db, scope, command(1));
      const second = await recordOfflineCommand(db, scope, command(2));
      const third = await recordOfflineCommand(db, scope, command(3));
      await settleOfflineCommand(
        db,
        scope,
        { commandId: second.command.id, outcome: 'REJECTED', reason: 'Synthetic refusal' },
        now
      );
      expect(await pendingOfflineCommands(db, scope, deviceId)).toMatchObject([
        { id: first.command.id, sequence: 1, clientOriginAt: command(1).clientOriginAt },
        { id: third.command.id, sequence: 3, clientOriginAt: command(3).clientOriginAt },
      ]);
    });
  });

  it('returns no pending commands for the wrong branch or business', async () => {
    const { scope, deviceId, command } = await counter();
    const sibling = await counter();
    const other = await counter(otherOrganizationId);
    await tenancy.withTenantDb(organizationId, async (db) => {
      expect(await pendingOfflineCommands(db, scope, deviceId)).toEqual([]);
      await recordOfflineCommand(db, scope, command(1));
      expect(await pendingOfflineCommands(db, scope, deviceId)).toHaveLength(1);
      expect(await pendingOfflineCommands(db, sibling.scope, deviceId)).toEqual([]);
      await expect(recordOfflineCommand(db, sibling.scope, command(1))).rejects.toMatchObject({
        reason: 'DEVICE_NOT_USABLE',
      });
    });
    await tenancy.withTenantDb(otherOrganizationId, async (db) => {
      expect(await pendingOfflineCommands(db, other.scope, deviceId)).toEqual([]);
      await expect(recordOfflineCommand(db, other.scope, command(1))).rejects.toMatchObject({
        reason: 'DEVICE_NOT_USABLE',
      });
    });
  });

  it('cannot settle or defer a command outside the selected branch', async () => {
    const { scope, deviceId, command } = await counter();
    const sibling = await counter();
    await tenancy.withTenantDb(organizationId, async (db) => {
      const { command: stored } = await recordOfflineCommand(db, scope, command(1));
      await expect(
        settleOfflineCommand(
          db,
          sibling.scope,
          { commandId: stored.id, outcome: 'ACCEPTED', serverRef: 'synthetic-sale' },
          now
        )
      ).rejects.toMatchObject({ reason: 'NOT_FOUND' });
      await expect(
        deferOfflineCommand(
          db,
          sibling.scope,
          { commandId: stored.id, error: 'Synthetic retry' },
          now
        )
      ).rejects.toMatchObject({ reason: 'NOT_FOUND' });
      expect(await pendingOfflineCommands(db, scope, deviceId)).toMatchObject([
        { id: stored.id, status: 'PENDING', attempts: 0, settledAt: null, nextAttemptAt: null },
      ]);
    });
  });

  it.each([0, -1, 2_147_483_647])(
    'refuses initial sequence %i without advancing the cursor',
    async (sequence) => {
      const { scope, command } = await counter();
      await expect(
        tenancy.withTenantDb(organizationId, (db) =>
          recordOfflineCommand(db, scope, command(sequence))
        )
      ).rejects.toMatchObject({ reason: 'SEQUENCE_OUT_OF_ORDER' });

      const first = await tenancy.withTenantDb(organizationId, (db) =>
        recordOfflineCommand(db, scope, command(1))
      );
      expect(first).toMatchObject({
        replayed: false,
        command: { sequence: 1, receiptNumber: null },
      });
    }
  );

  it('caps the retry delay and dead-letters on exactly the configured attempt limit', async () => {
    const { scope, deviceId, command } = await counter();
    const policy = { maxAttempts: 3, baseDelayMs: 700, maxDelayMs: 1_000 };

    await tenancy.withTenantDb(organizationId, async (db) => {
      const { command: stored } = await recordOfflineCommand(db, scope, command(1));
      const input = { commandId: stored.id, error: 'Synthetic retry' };

      expect(await deferOfflineCommand(db, scope, input, now, policy)).toMatchObject({
        status: 'PENDING',
        attempts: 1,
        nextAttemptAt: new Date(now.getTime() + 700),
      });
      const secondAt = new Date(now.getTime() + 700);
      expect(await deferOfflineCommand(db, scope, input, secondAt, policy)).toMatchObject({
        status: 'PENDING',
        attempts: 2,
        nextAttemptAt: new Date(secondAt.getTime() + 1_000),
      });
      const thirdAt = new Date(secondAt.getTime() + 1_000);
      expect(await deferOfflineCommand(db, scope, input, thirdAt, policy)).toMatchObject({
        status: 'DEAD',
        attempts: 3,
        settledAt: thirdAt,
        nextAttemptAt: null,
        lastError: input.error,
        rejectionReason: 'Replay abandoned after 3 attempts.',
      });
      expect(await pendingOfflineCommands(db, scope, deviceId)).toEqual([]);
      await expect(deferOfflineCommand(db, scope, input, thirdAt, policy)).rejects.toMatchObject({
        reason: 'ALREADY_SETTLED',
      });
    });
  });

  it('reports an identical retry of an unattempted pending command as a replay', async () => {
    const { scope, command } = await counter();
    const input = command(1);
    const first = await tenancy.withTenantDb(organizationId, (db) =>
      recordOfflineCommand(db, scope, input)
    );
    const duplicate = await tenancy.withTenantDb(organizationId, (db) =>
      recordOfflineCommand(db, scope, input)
    );
    expect(duplicate.command.id).toBe(first.command.id);
    expect(duplicate.replayed).toBe(true);
    await tenancy.withTenantDb(organizationId, async (db) => {
      expect(await pendingOfflineCommands(db, scope, input.deviceId)).toMatchObject([
        { id: first.command.id, status: 'PENDING', attempts: 0 },
      ]);
      await settleOfflineCommand(
        db,
        scope,
        { commandId: first.command.id, outcome: 'ACCEPTED', serverRef: 'synthetic-sale' },
        now
      );
      expect(await pendingOfflineCommands(db, scope, input.deviceId)).toEqual([]);
    });
  });
});
