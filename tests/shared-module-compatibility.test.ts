/** @vitest-environment node */
import { describe, expect, it, vi } from 'vitest';
import { AGENCY_SUITE_MODULES } from '../prisma/catalog-sync';
import {
  ALL_VERTICALS,
  mandatoryModulesForVertical,
  type OrganizationVertical,
} from '@/lib/vertical-catalog';
import {
  MODULE_CATALOG,
  isModuleGranted,
  isModuleCompatibleWithVertical,
  moduleForApiScope,
  moduleForPath,
  moduleForProcedure,
  isVerticalBaselineModule,
  operationalFinanceSource,
} from '@/lib/module-catalog';
import { resolveOrganizationEntitlements } from '@/lib/entitlements';

const withControl = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tenancy/scoped-db', () => ({ withPlatformDb: withControl }));

const shared = MODULE_CATALOG.filter((m) => m.vertical === null);
const specialist = MODULE_CATALOG.filter((m) => m.vertical !== null);
const catalog = MODULE_CATALOG.map((module) => ({ ...module, id: module.key, active: true }));
const now = new Date('2026-09-01T00:00:00Z');
const later = new Date('2026-10-01T00:00:00Z');
const future = 'FUTURE_FIXTURE' as OrganizationVertical;

async function resolve(
  vertical: OrganizationVertical,
  options: {
    packageKeys?: string[];
    contractKeys?: string[];
    overrides?: { key: string; status: string; expiresAt?: Date }[];
  } = {}
) {
  const links = (keys: string[]) =>
    keys.map((id) => ({ module: { id, active: true }, limits: { max: 5 }, seatLimit: null }));
  const control = {
    platformModule: { findMany: async () => catalog },
    platformPackage: {
      findUnique: async () => ({ moduleLinks: links(options.packageKeys ?? []) }),
    },
    platformContract: {
      findMany: async () =>
        options.contractKeys
          ? [
              {
                modules: links(options.contractKeys),
                seatLimit: 15,
                endDate: later,
                graceUntil: null,
              },
            ]
          : [],
    },
  };
  withControl.mockImplementationOnce((run: (db: typeof control) => unknown) => run(control));
  return resolveOrganizationEntitlements(
    'tenant',
    {
      organization: {
        findUnique: async () => ({ id: 'tenant', vertical, packageId: 'plan', seatLimit: 5 }),
      },
      organizationModule: {
        findMany: async () =>
          options.overrides?.map(({ key, status, expiresAt }) => ({
            moduleId: key,
            status,
            startsAt: now,
            expiresAt: expiresAt ?? null,
            seatLimit: null,
            overrides: null,
          })) ?? [],
      },
      organizationLimit: { findMany: async () => [] },
      user: { count: async () => 1 },
    } as never,
    now
  );
}

describe('shared module compatibility', () => {
  it('keeps one authoritative definition per key and no foreign specialist in Agency Suite', () => {
    expect(mandatoryModulesForVertical(future)).toEqual([]);
    expect(new Set(catalog.map((m) => m.key)).size).toBe(catalog.length);
    expect(shared.map((m) => m.key)).toEqual(
      expect.arrayContaining([
        'dashboard',
        'notifications',
        'admin',
        'finance',
        'projects',
        'clients',
        'chat',
        'notes',
        'meetings',
        'hr',
        'reviews',
        'audit',
        'api',
        'webhooks',
        'email',
        'branding',
        'domains',
        'identity',
        'scim',
        'data',
      ])
    );
    for (const [key] of AGENCY_SUITE_MODULES)
      expect(isModuleCompatibleWithVertical({ key }, 'AGENCY')).toBe(true);
  });

  it('maps protected entry points to the same grants everywhere', () => {
    for (const [path, key] of Object.entries({
      'team.inviteMember': 'admin',
      'team.list': 'hr',
      'teamStats.summary': 'hr',
      'projects.list': 'projects',
      'trelloImport.start': 'projects',
      'finance.invoices': 'finance',
      'operationalFinance.summary': 'finance',
      'clients.list': 'clients',
      'chat.list': 'chat',
      'notes.list': 'notes',
      'reviews.list': 'reviews',
      'meetings.list': 'meetings',
      'apiTokens.create': 'api',
      'webhooks.create': 'webhooks',
      'audit.list': 'audit',
      'organizationAdmin.updateBrand': 'branding',
      'organizationAdmin.addDomain': 'domains',
      'organizationAdmin.createScimToken': 'scim',
      'organizationAdmin.scheduleScimRetirement': 'scim',
    }))
      expect(moduleForProcedure(path), path).toBe(key);
    for (const [domain, key] of Object.entries({
      team: 'hr',
      tasks: 'projects',
      projects: 'projects',
      clients: 'clients',
      finance: 'finance',
      meetings: 'meetings',
    }))
      expect(moduleForApiScope(domain + ':read')).toBe(key);
  });

  describe.each([...ALL_VERTICALS, future])('%s', (vertical) => {
    it.each(shared)(
      'resolves $key independently through package, contract and override',
      async ({ key, band, routePrefix }) => {
        const required = band === 'BASELINE' || isVerticalBaselineModule(vertical, key);
        const base = await resolve(vertical);
        expect(base.enabledModules.includes(key)).toBe(required);
        expect(isModuleGranted(key, [], vertical)).toBe(required);
        expect(isModuleCompatibleWithVertical({ key, vertical: 'AGENCY' }, vertical)).toBe(true);
        const pkg = await resolve(vertical, { packageKeys: [key] });
        const contract = await resolve(vertical, { contractKeys: [key] });
        const override = await resolve(vertical, { overrides: [{ key, status: 'ENABLED' }] });
        for (const [view, source] of [
          [pkg, 'PACKAGE'],
          [contract, 'CONTRACT'],
          [override, 'OVERRIDE'],
        ] as const) {
          expect(view.modules.find((m) => m.key === key)).toMatchObject({
            enabled: true,
            source: required ? 'BASELINE' : source,
          });
          expect(view.enabledModules.sort()).toEqual(
            [...new Set([...base.enabledModules, key])].sort()
          );
          expect(operationalFinanceSource(view)).toBeNull();
        }
        for (const restriction of [{ status: 'DISABLED' }, { status: 'TRIAL', expiresAt: now }]) {
          const denied = await resolve(vertical, {
            packageKeys: [key],
            contractKeys: [key],
            overrides: [{ key, ...restriction }],
          });
          expect(isModuleGranted(key, denied.enabledModules, vertical)).toBe(required);
        }
        if (
          [
            'dashboard',
            'projects',
            'clients',
            'finance',
            'chat',
            'meetings',
            'notes',
            'hr',
            'reviews',
            'audit',
          ].includes(key)
        )
          expect(moduleForPath(routePrefix, vertical)).toBe(key);
      }
    );

    it('rejects stale specialist grants and limits from any source while retaining all shared features', async () => {
      const keys = catalog.map((m) => m.key);
      const mixed = await resolve(vertical, {
        packageKeys: keys,
        contractKeys: keys,
        overrides: keys.map((key) => ({ key, status: 'ENABLED' })),
      });
      for (const { key } of shared) expect(mixed.enabledModules).toContain(key);
      for (const { key, vertical: owner } of specialist) {
        expect(mixed.enabledModules.includes(key)).toBe(owner === vertical);
        expect(isModuleGranted(key, keys, vertical)).toBe(owner === vertical);
        if (owner !== vertical) expect(mixed.limits[key + '.max']).toBeUndefined();
      }
    });
  });
});
