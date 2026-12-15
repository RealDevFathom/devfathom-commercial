import { describe, expect, it, vi } from 'vitest';
import { recordAudit } from '@/server/audit';
import {
  assertBranchMayOperate,
  assertStoredBranchMayOperate,
  assertStoredPharmacyMayOperate,
  BranchOperationDeniedError,
  branchRuleSetProvisional,
  evaluateBranchRegulatoryStatus,
  isLegacyPlaceholderProfile,
  pharmacistPresentAt,
  regulatoryProfileBindingDenial,
  regulatoryStartInstant,
  type BranchOperationAction,
  type BranchRegulatoryState,
} from './regulatory';

vi.mock('@/server/audit', () => ({ recordAudit: vi.fn() }));

const at = new Date('2026-09-02T12:00:00.000Z');

function validState(): BranchRegulatoryState {
  return {
    branchId: 'branch-a',
    licenceCategory: 'PHARMACY',
    licenceValidFrom: new Date('2026-01-01T00:00:00.000Z'),
    licenceValidTo: new Date('2027-01-01T00:00:00.000Z'),
    licenceEvidenceFileRef: '/api/files/licence-evidence.pdf',
    permittedSchedules: ['RX'],
    qualifiedPersonRegistration: 'QP-1',
    qualifiedPersonValidFrom: new Date('2026-01-01T00:00:00.000Z'),
    qualifiedPersonValidTo: new Date('2027-01-01T00:00:00.000Z'),
    qualifiedPersonCoverageRosterRef: 'roster-1',
    ruleSet: {
      licenceCategories: { provisional: false, values: ['PHARMACY'] },
      permittedSchedules: { provisional: false, values: ['RX'] },
      pharmacistCoverageRule: { provisional: false, values: {} },
    },
    auditDenied: vi.fn(),
  };
}

function expectDenied(state: BranchRegulatoryState, reason: BranchOperationDeniedError['reason']) {
  expect(() =>
    assertBranchMayOperate(state, {
      name: 'DISPENSE',
      at,
      schedule: 'RX',
      requiresQualifiedPerson: true,
    })
  ).toThrowError(new BranchOperationDeniedError(reason));
  expect(state.auditDenied).toHaveBeenCalledOnce();
  expect(state.auditDenied).toHaveBeenCalledWith(
    reason,
    expect.objectContaining({ name: 'DISPENSE' })
  );
}

describe('assertBranchMayOperate', () => {
  it('permits a confirmed, valid licence, coverage and schedule', () => {
    const state = validState();
    expect(() =>
      assertBranchMayOperate(state, {
        name: 'DISPENSE',
        at,
        schedule: 'RX',
        requiresQualifiedPerson: true,
      })
    ).not.toThrow();
    expect(state.auditDenied).not.toHaveBeenCalled();
  });

  it('accepts real licence evidence through the same activation primitive', () => {
    const state = validState();
    state.licenceEvidenceFileRef = '/api/files/licence-evidence.pdf';

    expect(() =>
      assertBranchMayOperate(state, {
        name: 'ACTIVATE',
        at,
        requiresQualifiedPerson: true,
      })
    ).not.toThrow();
  });

  it('does not bypass the controlled schedule or qualified-person Rx gate', () => {
    const controlled = validState();
    controlled.permittedSchedules = [];
    expectDenied(controlled, 'SCHEDULE_NOT_PERMITTED');

    const rx = validState();
    rx.qualifiedPersonCoverageRosterRef = '';
    expectDenied(rx, 'QUALIFIED_PERSON_COVERAGE_MISSING');
  });

  it.each(['OTC', 'RX', 'CONTROLLED'])(
    'permits %s through the placeholder wildcards',
    (schedule) => {
      const state = validState();
      state.licenceCategory = '*';
      state.permittedSchedules = ['OTC', 'RX', 'CONTROLLED'];
      state.ruleSet.licenceCategories = { provisional: false, values: ['*'] };
      state.ruleSet.permittedSchedules = { provisional: false, values: ['*'] };

      expect(() =>
        assertBranchMayOperate(state, {
          name: 'DISPENSE',
          at,
          schedule,
          requiresQualifiedPerson: true,
        })
      ).not.toThrow();
    }
  );

  it('fails closed and audits an expired licence', () => {
    const state = validState();
    state.licenceValidTo = new Date('2026-09-01');
    expectDenied(state, 'LICENCE_INVALID');
  });

  it('fails closed and audits missing qualified-person coverage', () => {
    const state = validState();
    state.qualifiedPersonCoverageRosterRef = '';
    expectDenied(state, 'QUALIFIED_PERSON_COVERAGE_MISSING');
  });

  it('fails closed and audits a schedule absent from the branch licence', () => {
    const state = validState();
    state.permittedSchedules = [];
    expectDenied(state, 'SCHEDULE_NOT_PERMITTED');
  });

  it('never treats a provisional jurisdiction rule as a warning', () => {
    const state = validState();
    state.ruleSet.licenceCategories = { provisional: true, values: ['PHARMACY'] };
    expectDenied(state, 'RULE_SET_UNCONFIRMED');
  });
});

describe('assertStoredBranchMayOperate', () => {
  function storedProfile(overrides: Record<string, unknown> = {}) {
    return {
      ...validState(),
      provinceCode: 'PK-PB',
      premises: { addressLine: '12 Mall Road', city: 'Lahore' },
      branch: {
        active: true,
        provinceCode: 'PB',
        addressLine: '12 Mall Road',
        city: 'Lahore',
      },
      jurisdictionRuleSet: validState().ruleSet,
      ...overrides,
    };
  }

  function storedDb(profile: ReturnType<typeof storedProfile>) {
    return {
      branchRegulatoryProfile: { findFirst: vi.fn(async () => profile) },
    } as never;
  }

  it('permits a matching profile and scopes the lookup to the requested tenant and branch', async () => {
    const findFirst = vi.fn(async () => storedProfile());
    const db = { branchRegulatoryProfile: { findFirst } } as never;
    await expect(
      assertStoredBranchMayOperate(db, 'org-a', 'branch-a', { name: 'ACTIVATE', at })
    ).resolves.toBeUndefined();
    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: 'org-a',
        branchId: 'branch-a',
        effectiveFrom: { lte: at },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }],
      },
      include: { jurisdictionRuleSet: true, branch: true },
      orderBy: { effectiveFrom: 'desc' },
    });
  });

  it('accepts equivalent province codes, casing and whitespace in premises', async () => {
    const profile = storedProfile({
      provinceCode: ' pk-pb ',
      premises: { addressLine: ' 12  MALL Road ', city: ' LAHORE ' },
    });
    await expect(
      assertStoredBranchMayOperate(storedDb(profile), 'org-a', 'branch-a', {
        name: 'ACTIVATE',
        at,
      })
    ).resolves.toBeUndefined();
  });

  it('refuses an otherwise valid profile when its branch is inactive', async () => {
    const profile = storedProfile({
      branch: { ...storedProfile().branch, active: false },
    });
    await expect(
      assertStoredBranchMayOperate(storedDb(profile), 'org-a', 'branch-a', {
        name: 'ACTIVATE',
        at,
      })
    ).rejects.toThrowError(new BranchOperationDeniedError('BRANCH_INACTIVE'));
  });

  it.each([
    ['province', { provinceCode: 'PK-SD' }],
    ['address', { premises: { addressLine: '99 Other Road', city: 'Lahore' } }],
    ['city', { premises: { addressLine: '12 Mall Road', city: 'Karachi' } }],
    ['missing premises', { premises: null }],
    ['malformed premises', { premises: { addressLine: 12, city: 'Lahore' } }],
  ])('refuses a profile whose %s is not bound to the branch', async (_field, mismatch) => {
    await expect(
      assertStoredBranchMayOperate(storedDb(storedProfile(mismatch)), 'org-a', 'branch-a', {
        name: 'ACTIVATE',
        at,
      })
    ).rejects.toThrowError(new BranchOperationDeniedError('PROFILE_PREMISES_MISMATCH'));
    expect(recordAudit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organizationId: 'org-a',
        targetId: 'branch-a',
        errorCode: 'PROFILE_PREMISES_MISMATCH',
        outcome: 'FAILURE',
      })
    );
  });
});

describe('legacy pk_pb_placeholder_v1 profiles', () => {
  const legacyPlaceholder = (overrides: Record<string, unknown> = {}) => ({
    ...validState(),
    isPlaceholder: true,
    jurisdictionRuleSetId: 'pk_pb_placeholder_v1',
    provinceCode: 'PB',
    premises: { label: 'PLACEHOLDER – not a real licence' },
    branch: { active: true, provinceCode: 'PB', addressLine: '12 Mall Road', city: 'Lahore' },
    jurisdictionRuleSet: validState().ruleSet,
    ...overrides,
  });
  const dbFor = (profile: unknown) =>
    ({ branchRegulatoryProfile: { findFirst: vi.fn(async () => profile) } }) as never;
  const activate: BranchOperationAction = { name: 'ACTIVATE', at };

  it.each([
    ['original premises', { addressLine: '12 Mall Road', city: 'Lahore' }],
    ['changed address', { addressLine: '99 Other Road', city: 'Lahore' }],
    ['changed city', { addressLine: '12 Mall Road', city: 'Rawalpindi' }],
  ])('requires a bound successor at the %s', async (_case, site) => {
    const legacy = legacyPlaceholder({ branch: { ...legacyPlaceholder().branch, ...site } });
    expect(isLegacyPlaceholderProfile(legacy)).toBe(true);
    for (const action of [activate, { name: 'DISPENSE', at, schedule: 'RX' }]) {
      await expect(
        assertStoredBranchMayOperate(dbFor(legacy), 'org-a', 'branch-a', action)
      ).rejects.toThrowError(new BranchOperationDeniedError('PROFILE_PREMISES_MISMATCH'));
      expect(recordAudit).toHaveBeenLastCalledWith(
        expect.objectContaining({
          organizationId: 'org-a',
          targetId: 'branch-a',
          errorCode: 'PROFILE_PREMISES_MISMATCH',
          outcome: 'FAILURE',
          metadata: { operation: action.name, schedule: action.schedule ?? null },
        })
      );
    }
    expect(
      evaluateBranchRegulatoryStatus(legacy, true, at, { profile: legacy, site: legacy.branch })
    ).toMatchObject({ effective: true, inForce: false });

    const successor = { ...legacy, premises: { ...site, label: legacy.premises.label } };
    expect(isLegacyPlaceholderProfile(successor)).toBe(false);
    await expect(
      assertStoredBranchMayOperate(dbFor(successor), 'org-a', 'branch-a', activate)
    ).resolves.toBeUndefined();
    expect(
      evaluateBranchRegulatoryStatus(successor, true, at, {
        profile: successor,
        site: successor.branch,
      })
    ).toMatchObject({ effective: true, inForce: true });
  });

  it('still refuses a legacy placeholder off-branch or off-province', async () => {
    await expect(
      assertStoredBranchMayOperate(
        dbFor(legacyPlaceholder({ branch: { ...legacyPlaceholder().branch, active: false } })),
        'org-a',
        'branch-a',
        activate
      )
    ).rejects.toThrowError(new BranchOperationDeniedError('BRANCH_INACTIVE'));
    await expect(
      assertStoredBranchMayOperate(
        dbFor(legacyPlaceholder({ provinceCode: 'SD' })),
        'org-a',
        'branch-a',
        activate
      )
    ).rejects.toThrowError(new BranchOperationDeniedError('PROFILE_PREMISES_MISMATCH'));
  });

  it.each([
    ['a tenant-recorded profile', { isPlaceholder: false }],
    ['another rule set', { jurisdictionRuleSetId: 'pk_pb_v2' }],
    ['a placeholder that already records an address', { premises: { addressLine: '9 Elsewhere' } }],
  ])('refuses %s with incomplete premises', async (_case, overrides) => {
    const profile = legacyPlaceholder(overrides);
    expect(isLegacyPlaceholderProfile(profile)).toBe(false);
    await expect(
      assertStoredBranchMayOperate(dbFor(profile), 'org-a', 'branch-a', activate)
    ).rejects.toThrowError(new BranchOperationDeniedError('PROFILE_PREMISES_MISMATCH'));
  });
});

describe('regulatoryProfileBindingDenial', () => {
  const site = { active: true, provinceCode: 'PB', addressLine: '12 Mall Road', city: 'Lahore' };

  it('is shared by guard and status: bound, inactive, and mismatched profiles', () => {
    const bound = {
      provinceCode: 'PK-PB',
      premises: { addressLine: '12 mall road', city: 'Lahore' },
    };
    expect(regulatoryProfileBindingDenial(bound, site)).toBeNull();
    expect(regulatoryProfileBindingDenial(bound, { ...site, active: false })).toBe(
      'BRANCH_INACTIVE'
    );
    expect(
      regulatoryProfileBindingDenial(
        { ...bound, premises: { addressLine: '', city: '' } },
        {
          ...site,
          addressLine: '',
          city: '',
        }
      )
    ).toBe('PROFILE_PREMISES_MISMATCH');
  });
});

describe('assertStoredPharmacyMayOperate', () => {
  const sqlOf = (call: unknown[]) => (call[0] as TemplateStringsArray).join('?');

  function storedDb(status: string | null, profile: unknown = null) {
    const order: string[] = [];
    const db = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        order.push(strings.join('?').includes('organizations') ? 'lock:org' : 'lock:profile');
        return [];
      }),
      organization: {
        findUnique: vi.fn(async () => {
          order.push('read:org');
          return status === null ? null : { status };
        }),
      },
      branchRegulatoryProfile: {
        findFirst: vi.fn(async () => {
          order.push('read:profile');
          return profile;
        }),
      },
    };
    return { db, order };
  }

  it('refuses an onboarding organization before inspecting its branch profile', async () => {
    const { db } = storedDb('ONBOARDING');

    await expect(
      assertStoredPharmacyMayOperate(db as never, 'org-a', 'branch-a', {
        name: 'pharmacy.sale.create',
      })
    ).rejects.toEqual(new BranchOperationDeniedError('ORGANIZATION_NOT_ACTIVE'));
    expect(db.branchRegulatoryProfile.findFirst).not.toHaveBeenCalled();
  });

  it.each(['PROSPECT', 'SUSPENDED', 'TERMINATED', 'PURGING', 'PURGED', null])(
    'refuses a %s organization',
    async (status) => {
      const { db } = storedDb(status);

      await expect(
        assertStoredPharmacyMayOperate(db as never, 'org-a', 'branch-a', {
          name: 'pharmacy.sale.tender',
        })
      ).rejects.toEqual(new BranchOperationDeniedError('ORGANIZATION_NOT_ACTIVE'));
    }
  );

  it.each(['ACTIVE', 'GRACE'])(
    'lets a %s organization through to the branch profile check',
    async (status) => {
      const { db } = storedDb(status);

      // No profile: the denial now comes from the branch, proving the lifecycle check passed.
      await expect(
        assertStoredPharmacyMayOperate(db as never, 'org-a', 'branch-a', {
          name: 'pharmacy.sale.tender',
        })
      ).rejects.toEqual(new BranchOperationDeniedError('PROFILE_MISSING'));
      expect(db.branchRegulatoryProfile.findFirst).toHaveBeenCalled();
    }
  );

  it('admits a GRACE organization whose branch has a valid profile', async () => {
    const { auditDenied: _auditDenied, ruleSet, ...profile } = validState();
    const { db } = storedDb('GRACE', {
      ...profile,
      provinceCode: 'PK-PB',
      premises: { addressLine: '12 Mall Road', city: 'Lahore' },
      branch: { active: true, provinceCode: 'PB', addressLine: '12 Mall Road', city: 'Lahore' },
      jurisdictionRuleSet: ruleSet,
    });

    await expect(
      assertStoredPharmacyMayOperate(db as never, 'org-a', 'branch-a', {
        name: 'pharmacy.sale.create',
        at,
      })
    ).resolves.toBeUndefined();
  });

  it.each([
    [
      'BRANCH_INACTIVE',
      {
        branch: {
          active: false,
          provinceCode: 'PB',
          addressLine: '12 Mall Road',
          city: 'Lahore',
        },
      },
    ],
    ['PROFILE_PREMISES_MISMATCH', { premises: { addressLine: '99 Other Road', city: 'Lahore' } }],
    ['LICENCE_INVALID', { licenceValidTo: new Date('2026-09-01') }],
    ['QUALIFIED_PERSON_COVERAGE_MISSING', { qualifiedPersonCoverageRosterRef: '' }],
  ] as const)(
    'refuses sale settlement with %s despite an ACTIVE organization',
    async (reason, overrides) => {
      const { auditDenied: _auditDenied, ruleSet, ...profile } = validState();
      const { db } = storedDb('ACTIVE', {
        ...profile,
        provinceCode: 'PK-PB',
        premises: { addressLine: '12 Mall Road', city: 'Lahore' },
        branch: { active: true, provinceCode: 'PB', addressLine: '12 Mall Road', city: 'Lahore' },
        jurisdictionRuleSet: ruleSet,
        ...overrides,
      });

      await expect(
        assertStoredPharmacyMayOperate(db as never, 'org-a', 'branch-a', {
          name: 'pharmacy.sale.tender',
          at,
        })
      ).rejects.toEqual(new BranchOperationDeniedError(reason));
      expect(recordAudit).toHaveBeenLastCalledWith(
        expect.objectContaining({
          organizationId: 'org-a',
          targetId: 'branch-a',
          errorCode: reason,
        })
      );
    }
  );

  it('share-locks the organization and open branch profiles before reading them', async () => {
    const { db, order } = storedDb('ACTIVE');

    await expect(
      assertStoredPharmacyMayOperate(db as never, 'org-a', 'branch-a', {
        name: 'pharmacy.sale.create',
      })
    ).rejects.toEqual(new BranchOperationDeniedError('PROFILE_MISSING'));
    expect(order).toEqual(['lock:org', 'lock:profile', 'read:org', 'read:profile']);
    const [orgLock, profileLock] = db.$queryRaw.mock.calls.map(sqlOf);
    expect(orgLock).toMatch(/FROM organizations WHERE id = \? FOR SHARE/);
    expect(profileLock).toMatch(/pharmacy_branch_regulatory_profiles[\s\S]*FOR SHARE/);
    expect(db.$queryRaw.mock.calls[0]!.slice(1)).toEqual(['org-a']);
    expect(db.$queryRaw.mock.calls[1]!.slice(1)).toEqual(['org-a', 'branch-a']);
  });

  it('refuses an active organization when the branch has no effective profile', async () => {
    const { db } = storedDb('ACTIVE');

    await expect(
      assertStoredPharmacyMayOperate(db as never, 'org-a', 'branch-a', {
        name: 'pharmacy.sale.tender',
      })
    ).rejects.toEqual(new BranchOperationDeniedError('PROFILE_MISSING'));
  });
});

describe('evaluateBranchRegulatoryStatus', () => {
  it('stops reporting in force at the exact licence-expiry instant', () => {
    const state = validState();
    state.licenceValidTo = new Date('2026-10-21T00:00:00.000Z');
    const { auditDenied: _auditDenied, ...profile } = state;

    expect(
      evaluateBranchRegulatoryStatus(profile, true, new Date('2026-10-21T23:59:59.999Z'))
    ).toMatchObject({ effective: true, inForce: true, licenceExpired: false });
    expect(
      evaluateBranchRegulatoryStatus(profile, true, new Date('2026-10-22T00:00:00.000Z'))
    ).toMatchObject({ effective: true, inForce: false, licenceExpired: true });
  });

  it('agrees with the stored guard on province and premises binding', () => {
    const { auditDenied: _auditDenied, ...profile } = validState();
    const site = { active: true, provinceCode: 'PB', addressLine: '12 Mall Road', city: 'Lahore' };
    const bound = {
      provinceCode: 'PK-PB',
      premises: { addressLine: '12 Mall Road', city: 'Lahore' },
    };

    expect(
      evaluateBranchRegulatoryStatus(profile, true, at, { profile: bound, site })
    ).toMatchObject({ effective: true, inForce: true });
    for (const mismatched of [
      { ...bound, provinceCode: 'PK-SD' },
      { ...bound, premises: { addressLine: '99 Other Road', city: 'Lahore' } },
      { ...bound, premises: { addressLine: '12 Mall Road', city: 'Karachi' } },
      { ...bound, premises: { label: 'missing premises' } },
    ]) {
      expect(
        evaluateBranchRegulatoryStatus(profile, true, at, { profile: mismatched, site })
      ).toMatchObject({ effective: true, inForce: false });
    }
    expect(
      evaluateBranchRegulatoryStatus(profile, true, at, {
        profile: bound,
        site: { ...site, active: false },
      })
    ).toMatchObject({ inForce: false });
  });

  it('does not call a historical, ineffective version in force', () => {
    const { auditDenied: _auditDenied, ...profile } = validState();

    expect(evaluateBranchRegulatoryStatus(profile, false, at)).toMatchObject({
      effective: false,
      inForce: false,
      licenceExpired: false,
      qualifiedPersonCoverageExpired: false,
    });
  });
});

describe('DEV-298 start dates begin at the workspace’s local midnight', () => {
  const KARACHI = 'Asia/Karachi';
  // 00:00 and 04:59:59.999 PKT on 21 Oct 2026; 05:00 PKT is the old UTC boundary.
  const pktMidnight = new Date('2026-10-20T19:00:00.000Z');
  const pktBeforeFive = new Date('2026-10-20T23:59:59.999Z');
  const pktLastMinuteBefore = new Date('2026-10-20T18:59:59.999Z');

  function startsOn21October(): BranchRegulatoryState {
    const state = validState();
    state.licenceValidFrom = new Date('2026-10-21T00:00:00.000Z');
    state.qualifiedPersonValidFrom = new Date('2026-10-21T00:00:00.000Z');
    return state;
  }

  it('maps an instant to the stored encoding of the workspace day only when that is later', () => {
    expect(regulatoryStartInstant(pktMidnight, KARACHI)).toEqual(
      new Date('2026-10-21T00:00:00.000Z')
    );
    expect(regulatoryStartInstant(pktLastMinuteBefore, KARACHI)).toEqual(pktLastMinuteBefore);
    expect(regulatoryStartInstant(pktMidnight, 'UTC')).toEqual(pktMidnight);
    expect(regulatoryStartInstant(pktMidnight, null)).toEqual(pktMidnight);
    const newYork = new Date('2026-10-21T02:00:00.000Z');
    expect(regulatoryStartInstant(newYork, 'America/New_York')).toEqual(newYork);
  });

  it.each([pktMidnight, pktBeforeFive])(
    'permits a PKT licence on its calendar start day at %s',
    (instant) => {
      const state = startsOn21October();
      expect(() =>
        assertBranchMayOperate(state, {
          name: 'DISPENSE',
          at: instant,
          schedule: 'RX',
          requiresQualifiedPerson: true,
          timeZone: KARACHI,
        })
      ).not.toThrow();
      expect(state.auditDenied).not.toHaveBeenCalled();
    }
  );

  it('still refuses a PKT licence the minute before its calendar start day', () => {
    const state = startsOn21October();
    expect(() =>
      assertBranchMayOperate(state, {
        name: 'DISPENSE',
        at: pktLastMinuteBefore,
        requiresQualifiedPerson: true,
        timeZone: KARACHI,
      })
    ).toThrowError(new BranchOperationDeniedError('LICENCE_INVALID'));
  });

  it('starts qualified-person coverage on its PKT calendar day', () => {
    const state = validState();
    state.qualifiedPersonValidFrom = new Date('2026-10-21T00:00:00.000Z');
    expect(() =>
      assertBranchMayOperate(state, {
        name: 'DISPENSE',
        at: pktMidnight,
        requiresQualifiedPerson: true,
        timeZone: KARACHI,
      })
    ).not.toThrow();
  });

  it('expires the licence at the next PKT midnight', () => {
    const state = validState();
    state.licenceValidTo = new Date('2026-10-21T00:00:00.000Z');
    expect(() =>
      assertBranchMayOperate(state, {
        name: 'DISPENSE',
        at: pktBeforeFive,
        requiresQualifiedPerson: true,
        timeZone: KARACHI,
      })
    ).not.toThrow();
    expect(() =>
      assertBranchMayOperate(state, {
        name: 'DISPENSE',
        at: new Date('2026-10-21T19:00:00.000Z'),
        requiresQualifiedPerson: true,
        timeZone: KARACHI,
      })
    ).toThrowError(new BranchOperationDeniedError('LICENCE_INVALID'));
  });

  it('reports a profile starting today as in force from PKT midnight', () => {
    const { auditDenied: _auditDenied, ...profile } = startsOn21October();
    expect(
      evaluateBranchRegulatoryStatus(profile, true, pktMidnight, undefined, KARACHI)
    ).toMatchObject({ inForce: true, licenceExpired: false });
  });

  it('runtime gate selects the profile and passes the licence using the organization zone', async () => {
    const profile = {
      ...startsOn21October(),
      effectiveFrom: new Date('2026-10-21T00:00:00.000Z'),
      provinceCode: 'PK-PB',
      premises: { addressLine: '12 Mall Road', city: 'Lahore' },
      branch: { active: true, provinceCode: 'PB', addressLine: '12 Mall Road', city: 'Lahore' },
      jurisdictionRuleSet: validState().ruleSet,
    };
    const findFirst = vi.fn(async () => profile);
    const db = {
      $queryRaw: vi.fn(async () => []),
      organization: {
        findUnique: vi.fn(async () => ({ status: 'ACTIVE', timezone: KARACHI })),
      },
      branchRegulatoryProfile: { findFirst },
    };

    await expect(
      assertStoredPharmacyMayOperate(db as never, 'org-a', 'branch-a', {
        name: 'pharmacy.sale.tender',
        at: pktBeforeFive,
      })
    ).resolves.toBeUndefined();
    const dayStart = new Date('2026-10-21T00:00:00.000Z');
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          effectiveFrom: { lte: dayStart },
          OR: [{ effectiveTo: null }, { effectiveTo: { gt: dayStart } }],
        }),
      })
    );
  });
});

describe('pharmacist-presence hours (DEV-86)', () => {
  // 2026-09-02 is a Wednesday (day 3); 12:00Z is 17:00 in Asia/Karachi.
  const weekdays = {
    provisional: false,
    values: {
      presenceHours: {
        timeZone: 'Asia/Karachi',
        windows: [{ days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' }],
      },
    },
  };

  function dispense(state: BranchRegulatoryState, when: Date, presence = true) {
    assertBranchMayOperate(state, {
      name: 'DISPENSE',
      at: when,
      schedule: 'RX',
      requiresQualifiedPerson: true,
      requiresPharmacistPresence: presence,
    });
  }

  it('permits a regulated dispense inside a presence window, in the rule set time zone', () => {
    const state = validState();
    state.ruleSet.pharmacistCoverageRule = weekdays;
    expect(() => dispense(state, new Date('2026-09-02T11:59:00.000Z'))).not.toThrow();
    expect(() => dispense(state, new Date('2026-09-02T04:00:00.000Z'))).not.toThrow();
    expect(state.auditDenied).not.toHaveBeenCalled();
  });

  it.each([
    ['at the window end (exclusive)', '2026-09-02T12:00:00.000Z'],
    ['before the window opens', '2026-09-02T03:59:00.000Z'],
    ['on a day without a window', '2026-09-06T06:00:00.000Z'],
  ])('fails closed and audits a regulated dispense %s', (_case, iso) => {
    const state = validState();
    state.ruleSet.pharmacistCoverageRule = weekdays;
    expect(() => dispense(state, new Date(iso))).toThrowError(
      new BranchOperationDeniedError('PHARMACIST_NOT_PRESENT')
    );
    expect(state.auditDenied).toHaveBeenCalledWith(
      'PHARMACIST_NOT_PRESENT',
      expect.objectContaining({ name: 'DISPENSE' })
    );
  });

  it('does not apply presence hours to an act that does not need the pharmacist present', () => {
    const state = validState();
    state.ruleSet.pharmacistCoverageRule = weekdays;
    expect(() => dispense(state, new Date('2026-09-06T06:00:00.000Z'), false)).not.toThrow();
  });

  it('adds no hours restriction when the rule set declares no presence hours', () => {
    expect(pharmacistPresentAt({ provisional: false, values: {} }, at)).toBe(true);
    expect(
      pharmacistPresentAt({ provisional: false, values: { dispenseGrantRequired: true } }, at)
    ).toBe(true);
  });

  it.each([
    ['empty windows', { windows: [] }],
    ['no windows', {}],
    ['a null declaration', null],
    [
      'an unknown time zone',
      { timeZone: 'Mars/Base', windows: weekdays.values.presenceHours.windows },
    ],
    ['a malformed time', { windows: [{ days: [3], start: '9am', end: '17:00' }] }],
    ['an inverted window', { windows: [{ days: [3], start: '18:00', end: '09:00' }] }],
    ['an invalid weekday', { windows: [{ days: [7], start: '00:00', end: '24:00' }] }],
    [
      'one malformed window beside a valid one',
      { windows: [{ days: [3], start: '00:00', end: '24:00' }, { days: [3] }] },
    ],
  ])('fails closed on declared but unreadable presence hours: %s', (_case, presenceHours) => {
    expect(pharmacistPresentAt({ provisional: false, values: { presenceHours } }, at)).toBe(false);
  });

  it('accepts a full-day window ending at 24:00', () => {
    expect(
      pharmacistPresentAt(
        {
          provisional: false,
          values: { presenceHours: { windows: [{ days: [3], start: '00:00', end: '24:00' }] } },
        },
        at
      )
    ).toBe(true);
  });
});

describe('branchRuleSetProvisional (QA 11.08)', () => {
  const confirmed = { provisional: false, values: ['*'] };
  const ruleSet = (code: string, overrides: Record<string, unknown> = {}) => ({
    code,
    licenceCategories: confirmed,
    permittedSchedules: confirmed,
    pharmacistCoverageRule: { provisional: false },
    ...overrides,
  });
  const dbWith = (provinceCode: string | null, ruleSets: unknown[]) => {
    const findFirst = vi.fn(async () => (provinceCode === null ? null : { provinceCode }));
    const findMany = vi.fn(async () => ruleSets);
    return {
      db: { pharmacyBranch: { findFirst }, jurisdictionRuleSet: { findMany } } as never,
      findFirst,
      findMany,
    };
  };

  it('is provisional while any of the three rules the guard reads is unconfirmed', async () => {
    const { db } = dbWith('PB', [ruleSet('PB', { pharmacistCoverageRule: { provisional: true } })]);
    await expect(branchRuleSetProvisional(db, 'org-1', 'branch-1', at)).resolves.toBe(true);
  });

  it('is not provisional once every rule is confirmed', async () => {
    const { db } = dbWith('PB', [ruleSet('PB')]);
    await expect(branchRuleSetProvisional(db, 'org-1', 'branch-1', at)).resolves.toBe(false);
  });

  it('judges the branch’s own province, not another province’s confirmed rules', async () => {
    const { db } = dbWith('PB', [
      ruleSet('SD'),
      ruleSet('PB', { licenceCategories: { values: ['PHARMACY'] } }),
    ]);
    await expect(branchRuleSetProvisional(db, 'org-1', 'branch-1', at)).resolves.toBe(true);
  });

  it('counts a province with no published rules as provisional', async () => {
    const { db } = dbWith('PB', [ruleSet('SD')]);
    await expect(branchRuleSetProvisional(db, 'org-1', 'branch-1', at)).resolves.toBe(true);
  });

  it('reads only this organization’s branch, and says false for a branch it cannot see', async () => {
    const { db, findFirst } = dbWith(null, [ruleSet('PB', { permittedSchedules: {} })]);
    await expect(branchRuleSetProvisional(db, 'org-1', 'branch-9', at)).resolves.toBe(false);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'branch-9', organizationId: 'org-1' },
      select: { provinceCode: true },
    });
  });

  it('reads only published rules in force at the given time', async () => {
    const { db, findMany } = dbWith('PB', [ruleSet('PB')]);
    await branchRuleSetProvisional(db, 'org-1', 'branch-1', at);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        isPlaceholder: false,
        effectiveFrom: { lte: at },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }],
      },
      orderBy: { effectiveFrom: 'desc' },
    });
  });
});
