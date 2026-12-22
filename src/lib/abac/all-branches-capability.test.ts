// @vitest-environment node
/**
 * OW1: `pharmacy:all-branches` is exact-grant-only. Nothing implies it: not administration,
 * not any ready-made role, not a wildcard (the owner's `*` included, which is why the owner is
 * recognised by identity in `branch-reach.ts` instead), and a support session, which acts as
 * the user it names, holds it only if that user does.
 */
import { describe, expect, it } from 'vitest';
import { PHARMACY_ROLE_TEMPLATES } from '@/lib/vertical-catalog';
import { can } from './index';
import { capabilityMatches, decideFromRules, EXACT_GRANT_ONLY_ACTIONS } from './capabilities';
import { ALL_ACTIONS } from './policies';
import { PHARMACY_SUB_ROLES } from './pharmacy-sub-roles';
import { isWeightyPharmacySubRole } from './pharmacy-sub-role-weight';

const ACTION = 'pharmacy:all-branches';
type Rule = { capability: string; effect: 'ALLOW' | 'DENY' };
const allow = (capabilities: readonly string[]): Rule[] =>
  capabilities.map((capability) => ({ capability, effect: 'ALLOW' }));

function dbFor(roleRules: Rule[] | null, overrides: Rule[] = []) {
  const row = {
    organizationRole: roleRules === null ? null : { permissions: roleRules },
    permissionOverrides: overrides,
  };
  return { user: { findUnique: async () => row } } as unknown as NonNullable<
    Parameters<typeof can>[3]
  >['db'];
}
const holds = (
  role: 'ADMIN' | 'EMPLOYEE',
  roleRules: Rule[] | null,
  overrides: Rule[] = []
): Promise<boolean> =>
  can({ id: 'someone', role, status: 'ACTIVE' }, ACTION, undefined, {
    db: dbFor(roleRules, overrides),
  });

describe('OW1: pharmacy:all-branches is exact-grant-only', () => {
  it('is a catalogued action that only its exact name grants', () => {
    expect(ALL_ACTIONS).toContain(ACTION);
    expect(EXACT_GRANT_ONLY_ACTIONS.has(ACTION)).toBe(true);
    expect(capabilityMatches(ACTION, ACTION)).toBe(true);
    for (const wildcard of ['*', 'pharmacy:*', 'admin:*', 'pharmacy:all'])
      expect(capabilityMatches(wildcard, ACTION), wildcard).toBe(false);
    // A wildcard DENY still takes it away.
    expect(capabilityMatches('pharmacy:*', ACTION, 'DENY')).toBe(true);
    expect(capabilityMatches('*', ACTION, 'DENY')).toBe(true);
    expect(
      decideFromRules([...allow([ACTION]), { capability: 'pharmacy:*', effect: 'DENY' }], ACTION)
    ).toBe(false);
  });

  it('is not held through admin:access, ADMIN, or a role with the wildcard grant', async () => {
    expect(await holds('ADMIN', null)).toBe(false);
    expect(await holds('EMPLOYEE', null, allow(['admin:access']))).toBe(false);
    expect(await holds('ADMIN', allow(['admin:access']))).toBe(false);
    expect(await holds('ADMIN', allow(['*']))).toBe(false);
    expect(await holds('ADMIN', allow(['pharmacy:*']))).toBe(false);
    expect(await holds('EMPLOYEE', null, allow(['*', 'pharmacy:*']))).toBe(false);
  });

  it.each(PHARMACY_ROLE_TEMPLATES.map((template) => [template.key, template] as const))(
    'is not in the %s ready-made role, as an ADMIN or an EMPLOYEE',
    async (_key, template) => {
      expect(template.capabilities).not.toContain(ACTION);
      expect(await holds('ADMIN', allow(template.capabilities))).toBe(false);
      expect(await holds('EMPLOYEE', allow(template.capabilities))).toBe(false);
    }
  );

  it('is held only through the exact grant, and a refusal wins', async () => {
    expect(await holds('EMPLOYEE', null, allow([ACTION]))).toBe(true);
    expect(await holds('EMPLOYEE', allow([ACTION]))).toBe(true);
    expect(await holds('EMPLOYEE', allow([ACTION]), [{ capability: ACTION, effect: 'DENY' }])).toBe(
      false
    );
    expect(
      await holds('EMPLOYEE', null, [
        ...allow([ACTION]),
        { capability: 'pharmacy:*', effect: 'DENY' },
      ])
    ).toBe(false);
  });

  it('is never held by a support session beyond the user it acts as', async () => {
    // A support session is evaluated as the user it acts as: the same decision, never more.
    const nonHolder = allow(PHARMACY_ROLE_TEMPLATES.find((t) => t.key === 'manager')!.capabilities);
    expect(await holds('ADMIN', nonHolder)).toBe(false);
    expect(await holds('ADMIN', nonHolder, allow(['admin:access']))).toBe(false);
  });

  it('is one weighty, owner-only sub-role, filed under the Owner role', () => {
    const subRole = PHARMACY_SUB_ROLES.find((candidate) => candidate.key === 'all-branches')!;
    expect(subRole.actions).toEqual([ACTION]);
    expect(subRole.label).toBe('All branches');
    expect(subRole.homeRole).toBe('owner');
    expect(subRole.sensitive).toBe(true);
    expect(isWeightyPharmacySubRole(subRole.key)).toBe(true);
    expect(subRole.allows.map((line) => line.text)).toContain(
      'Can work at every branch, like the owner. Only the owner can give or remove this.'
    );
  });
});
