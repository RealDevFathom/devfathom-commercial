// @vitest-environment node
/**
 * The two onboarding paths share a conditional claim and account lock. Exercise
 * the actual transaction and verify committed lineage and rollback outside it.
 * This suite leaves synthetic tenants and pending jobs in its disposable DB.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { PlatformIdentity } from '@/lib/platform/auth';
import { db } from '@/lib/db';
import { withPlatformDb } from '@/lib/tenancy/scoped-db';

import { executePlatformCommand } from './commands';
import { PlatformSecurityError } from './security';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const suffix = randomBytes(4).toString('hex');
const packageId = `pkg_oppconv_${suffix}`;
const accountId = `acct_oppconv_${suffix}`;
const opportunityId = `opp_oppconv_${suffix}`;
const linkedAccountId = `acct_linked_${suffix}`;
const convertedOpportunityId = `opp_converted_${suffix}`;
const lostOpportunityId = `opp_oppconv_lost_${suffix}`;
const siblingOpportunityId = `opp_oppconv_sibling_${suffix}`;
const actor: PlatformIdentity = {
  sessionId: `sess_oppconv_${suffix}`,
  id: `plat_oppconv_${suffix}`,
  name: 'Opportunity conversion',
  email: `oppconv-${suffix}@test.local`,
  role: 'SUPER_ADMIN',
  expiresAt: new Date(Date.now() + 3_600_000),
  mfaEnabled: true,
};
const request = new Request('http://127.0.0.1/api/platform/control', { method: 'POST' });

function payload(slug: string, linkedOpportunityId: string) {
  return {
    slug,
    legalName: `Opportunity conversion ${suffix}`,
    displayName: `Opportunity conversion ${suffix}`,
    deploymentMode: 'SHARED' as const,
    packageId,
    timezone: 'UTC',
    locale: 'en',
    currency: 'usd',
    primaryContactName: 'Ops',
    primaryContactEmail: `ops-${suffix}@test.local`,
    adminName: 'Conversion Admin',
    adminEmail: `admin-${slug}@test.local`,
    adminPassword: randomBytes(24).toString('base64url'),
    opportunityId: linkedOpportunityId,
  };
}

describeIfDatabase('opportunity conversion on PostgreSQL', () => {
  const slugs = {
    missing: `oppconv-missing-${suffix}`,
    first: `oppconv-a-${suffix}`,
    second: `oppconv-b-${suffix}`,
    replay: `oppconv-replay-${suffix}`,
    lost: `oppconv-lost-${suffix}`,
    sibling: `oppconv-sibling-${suffix}`,
  };

  beforeAll(async () => {
    assertDisposableRlsDatabase(TEST_DATABASE_URL!);
    const target = new URL(TEST_DATABASE_URL!);
    const database = target.pathname.slice(1);
    if (
      !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
      !/(?:^|[_-])(test|e2e|disposable)(?:[_-]|$)/i.test(database) ||
      ['host', 'hostaddr', 'dbname'].some((param) => target.searchParams.has(param))
    ) {
      throw new Error('Opportunity conversion requires a disposable loopback database.');
    }
    vi.stubEnv('DATABASE_URL', TEST_DATABASE_URL);
    vi.stubEnv('PLATFORM_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
    await withPlatformDb(async (tx) => {
      const [connection] = await tx.$queryRaw<Array<{ database: string; restricted: boolean }>>`
        SELECT current_database() AS database,
               NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole) AS restricted
        FROM pg_roles WHERE rolname = current_user
      `;
      expect(connection).toEqual({ database, restricted: true });
      await tx.platformPackage.create({
        data: {
          id: packageId,
          key: `oppconv-${suffix}`,
          name: 'Opportunity conversion',
          vertical: 'AGENCY',
          active: true,
          defaultSeats: 5,
        },
      });
      await tx.platformAccount.createMany({
        data: [
          { id: accountId, name: `Account ${suffix}` },
          { id: linkedAccountId, name: `Linked account ${suffix}` },
        ],
      });
      await tx.platformOpportunity.createMany({
        data: [
          { id: opportunityId, accountId, name: 'Primary', stage: 'PROPOSAL' },
          { id: lostOpportunityId, accountId, name: 'Lost', stage: 'LOST' },
          {
            id: convertedOpportunityId,
            accountId: linkedAccountId,
            name: 'Original',
            stage: 'PROPOSAL',
          },
          {
            id: siblingOpportunityId,
            accountId: linkedAccountId,
            name: 'Sibling',
            stage: 'NEGOTIATION',
          },
        ],
      });
    });
    // The replay and sibling cases must work even when run without the race.
    await executePlatformCommand(
      actor,
      'organization.create',
      payload(`oppconv-original-${suffix}`, convertedOpportunityId),
      request
    );
    return async () => db.$disconnect();
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  async function organizationsWithSlugs(...candidates: string[]) {
    return withPlatformDb((tx) =>
      tx.organization.findMany({ where: { slug: { in: candidates } }, select: { id: true } })
    );
  }

  it('rejects a nonexistent opportunity with 409 before provisioning', async () => {
    const error = await executePlatformCommand(
      actor,
      'crm.opportunity.convert',
      payload(slugs.missing, `opp_oppconv_absent_${suffix}`),
      request
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect(error).toMatchObject({
      status: 409,
      message: 'Opportunity is not eligible for conversion.',
    });
    expect(await organizationsWithSlugs(slugs.missing)).toHaveLength(0);
  });

  it('serializes racing conversions and provisions exactly one tenant, job and link', async () => {
    const results = await Promise.allSettled([
      executePlatformCommand(
        actor,
        'crm.opportunity.convert',
        payload(slugs.first, opportunityId),
        request
      ),
      executePlatformCommand(
        actor,
        'organization.create',
        payload(slugs.second, opportunityId),
        request
      ),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(PlatformSecurityError);
    expect(rejected[0]?.reason).toMatchObject({
      status: 409,
      message: 'Opportunity is not eligible for conversion.',
    });

    const organizations = await organizationsWithSlugs(slugs.first, slugs.second);
    expect(organizations).toHaveLength(1);
    const organizationId = organizations[0]!.id;

    const state = await withPlatformDb(async (tx) => ({
      opportunity: await tx.platformOpportunity.findUniqueOrThrow({
        where: { id: opportunityId },
        select: { stage: true, wonAt: true, convertedOrganizationId: true },
      }),
      account: await tx.platformAccount.findUniqueOrThrow({
        where: { id: accountId },
        select: { organizationId: true, status: true },
      }),
      jobs: await tx.platformJob.findMany({
        where: { organizationId },
        select: { type: true, requestedById: true },
      }),
      events: await tx.platformOpportunityStageEvent.findMany({
        where: { opportunityId },
        select: { fromStage: true, toStage: true, changedById: true },
      }),
    }));
    expect(state.opportunity).toMatchObject({
      stage: 'WON',
      wonAt: expect.any(Date),
      convertedOrganizationId: organizationId,
    });
    expect(state.account).toEqual({ organizationId, status: 'CUSTOMER' });
    expect(state.jobs).toEqual([{ type: 'PROVISION_SHARED', requestedById: actor.id }]);
    expect(state.events).toEqual([
      { fromStage: 'PROPOSAL', toStage: 'WON', changedById: actor.id },
    ]);
  });

  it('rejects a sequential replay of a converted opportunity with 409', async () => {
    const error = await executePlatformCommand(
      actor,
      'crm.opportunity.convert',
      payload(slugs.replay, convertedOpportunityId),
      request
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(PlatformSecurityError);
    expect(error).toMatchObject({
      status: 409,
      message: 'Opportunity is not eligible for conversion.',
    });
    expect(await organizationsWithSlugs(slugs.replay)).toHaveLength(0);
  });

  it('rejects a lost opportunity and an opportunity whose account is already linked', async () => {
    const lost = await executePlatformCommand(
      actor,
      'crm.opportunity.convert',
      payload(slugs.lost, lostOpportunityId),
      request
    ).catch((caught: unknown) => caught);
    expect(lost).toMatchObject({
      status: 409,
      message: 'Opportunity is not eligible for conversion.',
    });

    const sibling = await executePlatformCommand(
      actor,
      'organization.create',
      payload(slugs.sibling, siblingOpportunityId),
      request
    ).catch((caught: unknown) => caught);
    expect(sibling).toMatchObject({
      status: 409,
      message: 'Account is already linked to an organization.',
    });

    expect(await organizationsWithSlugs(slugs.lost, slugs.sibling)).toHaveLength(0);
    // The rejected claim rolled back with its transaction.
    const opportunities = await withPlatformDb((tx) =>
      tx.platformOpportunity.findMany({
        where: { id: { in: [lostOpportunityId, siblingOpportunityId] } },
        select: { id: true, stage: true, wonAt: true, convertedOrganizationId: true },
        orderBy: { id: 'asc' },
      })
    );
    expect(opportunities).toEqual([
      { id: lostOpportunityId, stage: 'LOST', wonAt: null, convertedOrganizationId: null },
      {
        id: siblingOpportunityId,
        stage: 'NEGOTIATION',
        wonAt: null,
        convertedOrganizationId: null,
      },
    ]);
  });
});
