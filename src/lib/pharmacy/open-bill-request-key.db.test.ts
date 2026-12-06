// @vitest-environment node
/** X11b: opening a bill is safe to retry; a retried or concurrent identical request returns one bill. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  retirePharmacyRegulatoryRules,
  seedPharmacyRegulatoryProfile,
} from '@/lib/test-support/pharmacy-regulatory';
import { createSale } from './sales';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
const suite = TEST_DATABASE_URL ? describe : describe.skip;

const org = 'x11b_' + randomUUID().slice(0, 8);
const scope = { organizationId: org, branchId: org + '_branch', actorId: org + '_cashier' };
const other = { ...scope, actorId: org + '_other' };
const tenant = <T>(fn: (db: ScopedDb) => Promise<T>) => withTenantDb(org, fn, { timeout: 30000 });
const ruleSetIds: string[] = [];
const open = (key: string, payload = { quotation: false, deviceId: 'D1' }, who = scope) =>
  tenant((db) => createSale(db, who, false, undefined, { key, payload }));
const count = () => tenant((db) => db.pharmacySale.count({ where: { organizationId: org } }));

suite('X11b open bill request key', () => {
  beforeAll(async () => {
    await withPlatformDb((db) =>
      db.organization.create({
        data: {
          id: org,
          slug: org,
          legalName: org,
          displayName: org,
          vertical: 'PHARMACY',
          status: 'ACTIVE',
        },
      })
    );
    await tenant((db) =>
      db.pharmacyBranch.create({
        data: {
          id: scope.branchId,
          organizationId: org,
          code: org,
          name: 'QA',
          addressLine: 'QA',
          city: 'QA',
          provinceCode: 'PB',
        },
      })
    );
    ruleSetIds.push(await seedPharmacyRegulatoryProfile(withPlatformDb, tenant, scope.branchId));
  });
  afterAll(async () => {
    await retirePharmacyRegulatoryRules(withPlatformDb, ruleSetIds);
  });

  it('opens one bill for two concurrent identical requests', async () => {
    const key = randomUUID();
    const [a, b] = await Promise.all([open(key), open(key)]);
    expect(a.id).toBe(b.id);
    expect(await count()).toBe(1);
    const events = await tenant((db) => db.pharmacySaleEvent.count({ where: { saleId: a.id } }));
    expect(events).toBe(1);
  });

  it('returns the first bill on a later retry', async () => {
    const key = randomUUID();
    const first = await open(key);
    expect((await open(key)).id).toBe(first.id);
    expect(await count()).toBe(2);
  });

  it('refuses the same key with a different payload', async () => {
    const key = randomUUID();
    await open(key);
    await expect(open(key, { quotation: false, deviceId: 'D2' })).rejects.toMatchObject({
      reason: 'IDEMPOTENCY_CONFLICT',
    });
    expect(await count()).toBe(3);
  });

  it('scopes the key to the actor', async () => {
    const key = randomUUID();
    const a = await open(key);
    const b = await open(key, undefined, other);
    expect(a.id).not.toBe(b.id);
  });

  it('opens separate bills when no key is sent', async () => {
    const before = await count();
    await tenant((db) => createSale(db, scope));
    await tenant((db) => createSale(db, scope));
    expect(await count()).toBe(before + 2);
  });
});
