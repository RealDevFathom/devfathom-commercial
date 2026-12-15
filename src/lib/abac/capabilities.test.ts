import { describe, expect, it } from 'vitest';
import {
  PHARMACY_CHECKED_CAPABILITIES,
  PHARMACY_ROLE_TEMPLATES,
  PHARMACY_SOP_TEMPLATE_GRANTS,
} from '@/lib/vertical-catalog';
import { EXACT_GRANT_ONLY_ACTIONS, capabilityMatches } from './capabilities';
import { ALL_ACTIONS } from './policies';

export const intendedPharmacyGrants = {
  owner: ['pharmacy:*', 'reports:operational', 'reports:financial', 'pharmacy:safety'],
  'owner-operator': [
    'finance:read',
    'finance:manage',
    'reports:operational',
    'reports:financial',
    'pharmacy:orders',
    'pharmacy:dispense',
    'pharmacy:catalogue-review',
    'pharmacy:safety',
    'pharmacy:procurement',
    'pharmacy:inventory',
    'pharmacy:counter',
    'pharmacy:close',
    // DEV-958: closing a cash shift has its own permission.
    'pharmacy:shift-close',
    'pharmacy:manage',
    'pharmacy:procurement-approve',
    // DEV-19: the proprietor submits catalogue edits for review.
    'pharmacy:catalogue-edit',
  ],
  pharmacist: ['pharmacy:dispense', 'pharmacy:catalogue-review', 'pharmacy:close'],
  manager: [
    'pharmacy:manage',
    'pharmacy:shift-close',
    'pharmacy:orders',
    'pharmacy:procurement',
    'pharmacy:procurement-approve',
    // DEV-505: branch-scoped stock work for the branches a Manager runs.
    'pharmacy:inventory',
  ],
  cashier: ['pharmacy:counter', 'pharmacy:shift-close', 'pharmacy:orders'],
  // DEV-622: opt-in role for one person who dispenses and takes payment.
  'pharmacist-cashier': [
    'pharmacy:dispense',
    'pharmacy:catalogue-review',
    'pharmacy:close',
    'pharmacy:counter',
    'pharmacy:shift-close',
    'pharmacy:orders',
  ],
  procurement: ['pharmacy:procurement'],
  inventory: ['pharmacy:inventory'],
  // DEV-519: financial reports live behind the operational Reports surface.
  finance: ['reports:operational', 'reports:financial', 'finance:read', 'finance:manage'],
  auditor: ['reports:operational'],
};

describe('canonical capability contract (#130)', () => {
  it('grants exactly the intended actions to every pharmacy template', () => {
    // DEV-751: the SOP grants are a separate, append-only map (they never touch a
    // pharmacy operation grant), so the contract is base grants + SOP grants.
    expect(Object.fromEntries(PHARMACY_ROLE_TEMPLATES.map((r) => [r.key, r.capabilities]))).toEqual(
      Object.fromEntries(
        Object.entries(intendedPharmacyGrants).map(([key, grants]) => [
          key,
          [...grants, ...(PHARMACY_SOP_TEMPLATE_GRANTS[key] ?? [])],
        ])
      )
    );
    for (const role of PHARMACY_ROLE_TEMPLATES) {
      for (const grant of role.capabilities) {
        expect(
          grant === 'pharmacy:*' || ALL_ACTIONS.includes(grant as (typeof ALL_ACTIONS)[number])
        ).toBe(true);
      }
    }
    expect(
      intendedPharmacyGrants.cashier.some((g) => capabilityMatches(g, 'pharmacy:procurement'))
    ).toBe(false);
  });

  it.each([
    'pharmacy.*',
    'pharmacy.dispense',
    'pharmacy:*:*',
    'pharmacy:dis*',
    'pharmacy:',
    ':*',
    '*:*',
    ' pharmacy:*',
    'pharmacy:*\n',
  ])('ignores malformed grant %j', (grant) => {
    for (const action of [...ALL_ACTIONS, grant])
      expect(capabilityMatches(grant, action)).toBe(false);
  });
  it('matches only exact actions, * and namespace:*', () => {
    expect(capabilityMatches('*', 'pharmacy:counter')).toBe(true);
    expect(capabilityMatches('pharmacy:*', 'pharmacy:counter')).toBe(true);
    expect(capabilityMatches('*', 'pharmacy:dispense')).toBe(false);
    expect(capabilityMatches('pharmacy:*', 'pharmacy:dispense')).toBe(false);
    expect(capabilityMatches('pharmacy:*', 'reports:financial')).toBe(false);
    expect(capabilityMatches('pharmacy:dispense', 'pharmacy:safety')).toBe(false);
    expect(capabilityMatches('*', 'pharmacy.dispense')).toBe(false);
  });

  it('covers the checked pharmacy actions with the owner template', () => {
    const owner = PHARMACY_ROLE_TEMPLATES.find((role) => role.key === 'owner')!;
    for (const action of PHARMACY_CHECKED_CAPABILITIES) {
      expect(ALL_ACTIONS).toContain(action);
      // The owner's pharmacy:* never reaches the exact-grant-only actions; only its
      // explicit pharmacy:safety grant (#479 PV filing/review) does.
      expect(owner.capabilities.some((grant) => capabilityMatches(grant, action))).toBe(
        action !== 'finance:read' &&
          action !== 'finance:manage' &&
          (!EXACT_GRANT_ONLY_ACTIONS.has(action) || action === 'pharmacy:safety')
      );
    }
  });

  it('gives the owner exact pharmacy:safety but never dispense or catalogue review', () => {
    const owner = PHARMACY_ROLE_TEMPLATES.find((role) => role.key === 'owner')!;
    const holds = (action: string) =>
      owner.capabilities.some((grant) => capabilityMatches(grant, action));
    expect(holds('pharmacy:safety')).toBe(true);
    expect(holds('pharmacy:dispense')).toBe(false);
    expect(holds('pharmacy:catalogue-review')).toBe(false);
  });

  it.each([
    ['pharmacist', ['pharmacy:dispense', 'pharmacy:catalogue-review', 'pharmacy:close']],
    ['cashier', ['pharmacy:counter', 'pharmacy:shift-close', 'pharmacy:orders']],
    [
      'pharmacist-cashier',
      [
        'pharmacy:dispense',
        'pharmacy:catalogue-review',
        'pharmacy:close',
        'pharmacy:counter',
        'pharmacy:shift-close',
        'pharmacy:orders',
      ],
    ],
    ['finance', ['reports:operational', 'reports:financial', 'finance:read', 'finance:manage']],
    ['auditor', ['reports:operational']],
  ])('limits %s to its intended checked actions', (key, actions) => {
    const role = PHARMACY_ROLE_TEMPLATES.find((role) => role.key === key)!;
    expect(
      PHARMACY_CHECKED_CAPABILITIES.filter((action) =>
        role.capabilities.some((grant) => capabilityMatches(grant, action))
      )
    ).toEqual(expect.arrayContaining(actions));
    expect(
      PHARMACY_CHECKED_CAPABILITIES.filter((action) =>
        role.capabilities.some((grant) => capabilityMatches(grant, action))
      )
    ).toHaveLength(actions.length);
  });
});

describe('sensitive pharmacy actions need an exact grant', () => {
  const sensitive = [
    'pharmacy:dispense',
    'pharmacy:prescriptions',
    'pharmacy:safety',
    'pharmacy:catalogue-review',
  ];

  it('never matches them through `*` or `pharmacy:*`', () => {
    for (const action of sensitive) {
      expect(capabilityMatches('*', action)).toBe(false);
      expect(capabilityMatches('pharmacy:*', action)).toBe(false);
    }
  });

  it('still matches them through their exact grant, and only that one', () => {
    for (const action of sensitive) {
      expect(capabilityMatches(action, action)).toBe(true);
      for (const other of sensitive.filter((a) => a !== action)) {
        expect(capabilityMatches(other, action)).toBe(false);
      }
    }
  });

  it('still lets a wildcard DENY revoke them', () => {
    for (const action of sensitive) {
      expect(capabilityMatches('*', action, 'DENY')).toBe(true);
      expect(capabilityMatches('pharmacy:*', action, 'DENY')).toBe(true);
    }
  });

  it('leaves wildcards working for every other action', () => {
    expect(capabilityMatches('*', 'pharmacy:counter')).toBe(true);
    expect(capabilityMatches('pharmacy:*', 'pharmacy:counter')).toBe(true);
    expect(capabilityMatches('pharmacy:*', 'pharmacy:orders')).toBe(true);
    expect(capabilityMatches('*', 'reports:financial')).toBe(true);
    expect(capabilityMatches('pharmacy:*', 'reports:financial')).toBe(false);
    expect(capabilityMatches('pharmacy:counter', 'pharmacy:counter')).toBe(true);
    expect(capabilityMatches('pharmacy:counter', 'pharmacy:manage')).toBe(false);
  });
});

describe('DEV-66 discount without a manager approval', () => {
  it('is a checked pharmacy action the owner can grant to any role by name', () => {
    expect(ALL_ACTIONS).toContain('pharmacy:discount');
    expect(PHARMACY_CHECKED_CAPABILITIES).toContain('pharmacy:discount');
    expect(capabilityMatches('pharmacy:discount', 'pharmacy:discount')).toBe(true);
  });

  it('is never reached by a wildcard, so by default every discount needs a manager', () => {
    expect(EXACT_GRANT_ONLY_ACTIONS.has('pharmacy:discount')).toBe(true);
    expect(capabilityMatches('*', 'pharmacy:discount')).toBe(false);
    expect(capabilityMatches('pharmacy:*', 'pharmacy:discount')).toBe(false);
    expect(capabilityMatches('pharmacy:*', 'pharmacy:discount', 'DENY')).toBe(true);
  });

  it('is granted by no role template until the owner chooses', () => {
    for (const role of PHARMACY_ROLE_TEMPLATES)
      expect(role.capabilities.some((grant) => capabilityMatches(grant, 'pharmacy:discount'))).toBe(
        false
      );
  });
});
