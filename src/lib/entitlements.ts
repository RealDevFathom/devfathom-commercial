import 'server-only';

import { HOTEL_USERS_LIMIT, resolveEntitlementLimit } from '@/lib/entitlement-limits';
import type { Prisma } from '@/generated/prisma/client';
import {
  isModuleCompatibleWithVertical,
  isVerticalBaselineModule,
  moduleDefinitionForKey,
  verticalBaselineModules,
  type EntitlementView,
} from '@/lib/module-catalog';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';

type ModuleState = EntitlementView['modules'][number] & {
  limits: Record<string, number>;
};

function numericLimits(value: Prisma.JsonValue | null | undefined): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry): entry is [string, number] => typeof entry[1] === 'number')
      .map(([key, limit]) => [key, Math.max(0, Math.floor(limit))])
  );
}

type TenantEntitlementDb = Pick<
  ScopedDb,
  'organization' | 'organizationModule' | 'organizationLimit' | 'user'
>;

function readTenantState(db: TenantEntitlementDb, organizationId: string, now: Date) {
  const organizationPromise = db.organization.findUnique({
    where: { id: organizationId },
    select: {
      id: true,
      seatLimit: true,
      packageId: true,
      // §2.3 — additive: surfaced on the view below. Selecting one more
      // scalar does not affect the package → contract → override resolution
      // order applied further down.
      vertical: true,
    },
  });
  return Promise.all([
    organizationPromise,
    db.organizationModule.findMany({
      where: { organizationId },
      select: {
        moduleId: true,
        status: true,
        seatLimit: true,
        startsAt: true,
        expiresAt: true,
        overrides: true,
      },
    }),
    db.organizationLimit.findMany({
      where: {
        organizationId,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      select: { key: true, value: true },
    }),
    db.user.count({
      where: {
        organizationId,
        status: { in: ['ACTIVE', 'ON_LEAVE', 'INVITED'] },
      },
    }),
  ]);
}

/**
 * Package defaults establish the baseline, live contracts can add commercial
 * modules, and organization overrides are final (including explicit disable).
 */
export async function resolveOrganizationEntitlements(
  organizationId: string,
  db: TenantEntitlementDb,
  now = new Date()
): Promise<EntitlementView> {
  return resolveFromTenantState(
    organizationId,
    await readTenantState(db, organizationId, now),
    now
  );
}

/** Already inside a control-plane command. Reuse its transaction and locks. */
export async function resolvePlatformOrganizationEntitlements(
  organizationId: string,
  db: Prisma.TransactionClient,
  now = new Date()
): Promise<EntitlementView> {
  return resolveFromTenantState(
    organizationId,
    await readTenantState(db, organizationId, now),
    now,
    (run) => run(db)
  );
}

async function resolveFromTenantState(
  organizationId: string,
  tenantState: Awaited<ReturnType<typeof readTenantState>>,
  now: Date,
  readCatalog: <T>(run: (db: Prisma.TransactionClient) => Promise<T>) => Promise<T> = withPlatformDb
): Promise<EntitlementView> {
  const [organization, overrides, limits, activeSeats] = tenantState;
  if (!organization) throw new Error('Organization not found.');

  // The catalog, packages and contracts require control-plane RLS.
  const { catalog, packageRecord, contracts } = await readCatalog(async (platformDb) => {
    const [catalog, packageRecord, contracts] = await Promise.all([
      platformDb.platformModule.findMany({
        where: { active: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, key: true, name: true, band: true, vertical: true },
      }),
      organization?.packageId
        ? platformDb.platformPackage.findUnique({
            where: { id: organization.packageId },
            select: {
              moduleLinks: {
                where: { enabled: true },
                select: {
                  limits: true,
                  module: { select: { id: true, active: true } },
                },
              },
            },
          })
        : null,
      platformDb.platformContract.findMany({
        where: {
          organizationId,
          status: { in: ['ACTIVE', 'GRACE', 'RENEWAL_DUE'] },
          startDate: { lte: now },
          OR: [{ endDate: { gte: now } }, { graceUntil: { gte: now } }],
        },
        orderBy: { endDate: 'desc' },
        select: {
          seatLimit: true,
          endDate: true,
          graceUntil: true,
          modules: {
            select: {
              seatLimit: true,
              limits: true,
              module: { select: { id: true, active: true } },
            },
          },
        },
      }),
    ]);
    return { catalog, packageRecord, contracts };
  });

  const states = new Map<string, ModuleState>();
  for (const catalogModule of catalog) {
    if (!isModuleCompatibleWithVertical(catalogModule, organization.vertical)) continue;
    // DEV-913: a vertical's core shared modules (such as audit logs) are
    // baseline for that vertical, so no package, contract or override drops them.
    const baseline =
      catalogModule.band === 'BASELINE' ||
      isVerticalBaselineModule(organization.vertical, catalogModule.key);
    states.set(catalogModule.id, {
      key: catalogModule.key,
      name: catalogModule.name,
      enabled: baseline,
      source: baseline ? 'BASELINE' : 'NONE',
      seatLimit: null,
      expiresAt: null,
      limits: {},
    });
  }
  for (const key of verticalBaselineModules(organization.vertical)) {
    if ([...states.values()].some((state) => state.key === key)) continue;
    states.set(`vertical-baseline:${key}`, {
      key,
      name: moduleDefinitionForKey(key)?.name ?? key,
      enabled: true,
      source: 'BASELINE',
      seatLimit: null,
      expiresAt: null,
      limits: {},
    });
  }

  for (const link of packageRecord?.moduleLinks ?? []) {
    if (!link.module.active) continue;
    const state = states.get(link.module.id);
    if (!state || state.source === 'BASELINE') continue;
    Object.assign(state, {
      enabled: true,
      source: 'PACKAGE' as const,
      limits: numericLimits(link.limits),
    });
  }

  let effectiveSeatLimit = organization.seatLimit;
  for (const contract of contracts) {
    effectiveSeatLimit = Math.max(effectiveSeatLimit, contract.seatLimit);
    const expiresAt = (contract.graceUntil ?? contract.endDate).toISOString();
    for (const link of contract.modules) {
      if (!link.module.active) continue;
      const state = states.get(link.module.id);
      if (!state || state.source === 'BASELINE' || state.source === 'CONTRACT') continue;
      Object.assign(state, {
        enabled: true,
        source: 'CONTRACT' as const,
        seatLimit: link.seatLimit,
        expiresAt,
        limits: { ...state.limits, ...numericLimits(link.limits) },
      });
    }
  }

  for (const override of overrides) {
    const state = states.get(override.moduleId);
    if (!state || state.source === 'BASELINE') continue;
    const inWindow = override.startsAt <= now && (!override.expiresAt || override.expiresAt > now);
    Object.assign(state, {
      enabled: inWindow && (override.status === 'ENABLED' || override.status === 'TRIAL'),
      source: 'OVERRIDE' as const,
      seatLimit: override.seatLimit,
      expiresAt: override.expiresAt?.toISOString() ?? null,
      limits: { ...state.limits, ...numericLimits(override.overrides) },
    });
  }

  const effectiveLimits: Record<string, number> = Object.fromEntries(
    limits.map((limit) => [limit.key, limit.value])
  );
  for (const state of states.values()) {
    for (const [key, value] of Object.entries(state.limits)) {
      effectiveLimits[`${state.key}.${key}`] = value;
    }
  }

  if (organization.vertical === 'HOSPITALITY') {
    const users = resolveEntitlementLimit(effectiveLimits, HOTEL_USERS_LIMIT);
    if (users.status === 'configured')
      effectiveSeatLimit = Math.min(effectiveSeatLimit, users.value);
  }

  const serializedModules = [...states.values()].map((state) => ({
    key: state.key,
    name: state.name,
    enabled: state.enabled,
    source: state.source,
    seatLimit: state.seatLimit,
    expiresAt: state.expiresAt,
  }));
  return {
    organizationId,
    vertical: organization.vertical,
    seatLimit: effectiveSeatLimit,
    activeSeats,
    enabledModules: serializedModules
      .filter((module) => module.enabled)
      .map((module) => module.key),
    modules: serializedModules,
    limits: effectiveLimits,
  };
}

// Only callers queued before the first tenant read may share that read. A request
// arriving after a grant changes must never join a previously started snapshot.
const queuedEntitlementReads = new Map<string, Promise<EntitlementView>>();

export function resolveCurrentOrganizationEntitlements(
  organizationId: string
): Promise<EntitlementView> {
  const queued = queuedEntitlementReads.get(organizationId);
  if (queued) return queued;

  const pending = withTenantDb(organizationId, async (db) => {
    queuedEntitlementReads.delete(organizationId);
    const now = new Date();
    return { tenantState: await readTenantState(db, organizationId, now), now };
  })
    .then(({ tenantState, now }) => resolveFromTenantState(organizationId, tenantState, now))
    .finally(() => {
      // Connection acquisition can fail before the tenant read starts.
      if (queuedEntitlementReads.get(organizationId) === pending)
        queuedEntitlementReads.delete(organizationId);
    });
  queuedEntitlementReads.set(organizationId, pending);
  return pending;
}

export function hasModule(entitlements: EntitlementView, moduleKey: string): boolean {
  return entitlements.enabledModules.includes(moduleKey);
}

export function assertSeatAvailable(entitlements: EntitlementView): void {
  if (entitlements.activeSeats >= entitlements.seatLimit) {
    throw new Error(`Seat limit reached (${entitlements.activeSeats}/${entitlements.seatLimit}).`);
  }
}
