import { randomUUID } from 'node:crypto';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

export async function loadHarness() {
  const [tenancy, trpc, sop, library, database] = await Promise.all([
    import('@/lib/tenancy/scoped-db'),
    import('@/server/trpc'),
    import('@/server/routers/pharmacy-sop'),
    import('@/lib/pharmacy/sop-library'),
    import('@/lib/db'),
  ]);
  return {
    ...tenancy,
    db: database.db,
    app: trpc.router({ pharmacySop: sop.pharmacySopRouter }),
    sopRouter: sop.pharmacySopRouter,
    packs: library.PHARMACY_SOP_PACKS,
  };
}

export type Harness = Awaited<ReturnType<typeof loadHarness>>;
export type Caller = ReturnType<Harness['app']['createCaller']>['pharmacySop'];

const offset = (minutes: number) => new Date(Date.now() + minutes * 60_000);
export const today = () => new Date().toISOString().slice(0, 10);

export async function seedBusiness(db: ScopedDb, harness: Harness, foreign = false) {
  const organizationId = `d28_${randomUUID()}`;
  const timezone = foreign ? 'Asia/Tokyo' : 'Asia/Karachi';
  await db.organization.create({
    data: {
      id: organizationId,
      slug: organizationId,
      legalName: organizationId,
      displayName: organizationId,
      vertical: 'PHARMACY',
      timezone,
    },
  });
  return harness.withOrganizationDefaults(db, organizationId, async () => {
    const branch = async (code: string) =>
      db.pharmacyBranch.create({
        data: {
          code,
          name: `D28 branch ${code}`,
          addressLine: '1 Test Road',
          city: 'Test City',
          provinceCode: 'PB',
        },
      });
    const target = await branch('ONE');
    const other = await branch('TWO');
    const disabled = await branch('OFF');
    const engine = await db.restaurantBranch.create({
      data: { name: 'D28 engine site', timezone: 'UTC' },
    });
    await db.organizationDepartment.create({ data: { key: 'OPERATIONS', name: 'D28 operations' } });
    const role = await db.organizationRole.create({
      data: { key: 'd28-matrix', name: 'D28 SOP rights' },
    });
    await db.organizationRolePermission.createMany({
      data: ['sop:manage', 'sop:complete', 'sop:verify'].map((capability) => ({
        organizationRoleId: role.id,
        capability,
      })),
    });
    const user = async (label: string, branchIds: string[], granted = true) => {
      const actor = await db.user.create({
        data: {
          role: 'EMPLOYEE',
          name: `D28 ${label}`,
          email: `${organizationId}.${label}@example.test`,
          department: 'OPERATIONS',
          title: 'Test fixture',
          organizationId,
          organizationRoleId: granted ? role.id : null,
        },
      });
      for (const branchId of branchIds) {
        await db.pharmacyBranchAssignment.create({ data: { branchId, userId: actor.id } });
      }
      return actor.id;
    };
    const worker = await user('worker', [target.id, disabled.id]);
    const reviewer = await user('reviewer', [target.id]);
    const unrelated = await user('other-branch', [other.id]);
    const denied = await user('no-right', [target.id, disabled.id], false);
    const fresh = await user('fresh', [target.id]);

    await db.pharmacySopSite.create({
      data: { pharmacyBranchId: target.id, sopBranchId: engine.id, enabledByUserId: worker },
    });
    const otherEngine = await db.restaurantBranch.create({
      data: { name: 'D28 other engine site', timezone: 'UTC' },
    });
    await db.pharmacySopSite.create({
      data: { pharmacyBranchId: other.id, sopBranchId: otherEngine.id, enabledByUserId: unrelated },
    });
    const workerProfile = await db.restaurantStaffProfile.create({
      data: { userId: worker, displayName: 'D28 worker' },
    });
    const reviewerProfile = await db.restaurantStaffProfile.create({
      data: { userId: reviewer, displayName: 'D28 reviewer' },
    });
    const assistant = await db.restaurantJobRole.create({
      data: { key: 'pharmacy-assistant', name: 'D28 assistant' },
    });
    const manager = await db.restaurantJobRole.create({
      data: { key: 'pharmacy-manager', name: 'D28 manager' },
    });
    await db.restaurantStaffJobRole.createMany({
      data: [
        { staffProfileId: workerProfile.id, jobRoleId: assistant.id, branchId: engine.id },
        { staffProfileId: reviewerProfile.id, jobRoleId: manager.id, branchId: engine.id },
      ],
    });

    async function template(key: string) {
      const pack = harness.packs.find((item) => item.key === key);
      if (!pack) throw new Error(`Missing SOP fixture pack ${key}`);
      const row = await db.restaurantSopTemplate.create({ data: { name: pack.name } });
      const version = await db.restaurantSopTemplateVersion.create({
        data: { templateId: row.id, versionNumber: 1, status: 'PUBLISHED' },
      });
      const steps = [];
      for (const [index, step] of pack.steps.entries()) {
        steps.push(
          await db.restaurantSopTemplateStep.create({
            data: {
              templateVersionId: version.id,
              stepOrder: index + 1,
              title: step.title,
            },
          })
        );
      }
      return { id: row.id, versionId: version.id, steps };
    }
    const hygiene = await template('hygiene');
    const temperature = await template('temperature-log');
    const receiving = await template('receiving');
    const businessDate = new Date(today());
    const daily = await db.restaurantSopAssignment.create({
      data: {
        branchId: engine.id,
        templateId: hygiene.id,
        startDate: businessDate,
        dueTimeMinutes: 720,
        assigneeTargetType: 'PERSON',
        assigneeStaffProfileId: workerProfile.id,
      },
    });
    const pool = await db.restaurantSopAssignment.create({
      data: {
        branchId: engine.id,
        templateId: hygiene.id,
        startDate: businessDate,
        active: false,
        assigneeTargetType: 'ROLE',
        assigneeJobRoleId: assistant.id,
      },
    });
    const temp = await db.restaurantSopAssignment.create({
      data: {
        branchId: engine.id,
        templateId: temperature.id,
        startDate: businessDate,
        active: false,
        assigneeTargetType: 'PERSON',
        assigneeStaffProfileId: workerProfile.id,
      },
    });

    type Status = 'SCHEDULED' | 'IN_PROGRESS' | 'SUBMITTED';
    async function occurrence(
      assignmentId: string,
      fixture: typeof hygiene,
      status: Status,
      minutesAgo: number,
      completed = false,
      pooled = false
    ) {
      const row = await db.restaurantSopOccurrence.create({
        data: {
          assignmentId,
          templateVersionId: fixture.versionId,
          branchId: engine.id,
          businessDate,
          status,
          dueAt: offset(-minutesAgo),
          windowEndsAt: offset(60),
          startedAt: status === 'SCHEDULED' ? null : offset(-10),
          submittedAt: status === 'SUBMITTED' ? offset(-5) : null,
          assignedStaffProfileId: pooled ? null : workerProfile.id,
          poolJobRoleId: pooled ? assistant.id : null,
        },
      });
      await db.restaurantSopOccurrenceStep.createMany({
        data: fixture.steps.map((step) => ({
          occurrenceId: row.id,
          templateStepId: step.id,
          completed,
          completedAt: completed ? offset(-8) : null,
          completedByStaffProfileId: completed ? workerProfile.id : null,
        })),
      });
      return row.id;
    }
    const scheduled = await occurrence(daily.id, hygiene, 'SCHEDULED', 31);
    const inProgress = await occurrence(daily.id, hygiene, 'IN_PROGRESS', 32);
    const ready = await occurrence(daily.id, hygiene, 'IN_PROGRESS', 33, true);
    const submitted = await occurrence(daily.id, hygiene, 'SUBMITTED', 34, true);
    const rework = await occurrence(daily.id, hygiene, 'IN_PROGRESS', 35, true);
    const claimable = await occurrence(pool.id, hygiene, 'SCHEDULED', 36, false, true);
    const linking = await occurrence(temp.id, temperature, 'IN_PROGRESS', 37);
    await db.restaurantSopVerification.create({
      data: {
        occurrenceId: rework,
        action: 'REJECT',
        actorStaffProfileId: reviewerProfile.id,
        reason: 'Synthetic send-back',
        createdAt: offset(-12),
      },
    });
    const fridge = await db.pharmacyStockLocation.create({
      data: {
        branchId: target.id,
        code: 'D28-FRIDGE',
        name: 'D28 fridge',
        kind: 'FRIDGE',
        coldChain: true,
        minimumTemperatureC: 2,
        maximumTemperatureC: 8,
      },
    });
    const reading = await db.pharmacyTemperatureLog.create({
      data: {
        branchId: target.id,
        stockLocationId: fridge.id,
        actorId: worker,
        temperatureC: 5,
        outOfRange: false,
        recordedAt: offset(-5),
      },
    });
    return {
      organizationId,
      timezone,
      worker,
      reviewer,
      unrelated,
      denied,
      fresh,
      target,
      other,
      disabled,
      daily,
      hygiene,
      receiving,
      scheduled,
      inProgress,
      ready,
      submitted,
      rework,
      claimable,
      linking,
      reading,
    };
  });
}

export type Business = Awaited<ReturnType<typeof seedBusiness>>;

// Include full rows, not just counts, so a replay cannot silently rewrite timestamps or state.
export function snapshot(db: ScopedDb, organizationId: string) {
  const where = { organizationId };
  const orderBy = { id: 'asc' } as const;
  return Promise.all([
    db.restaurantBranch.findMany({ where, orderBy }),
    db.pharmacySopSite.findMany({ where, orderBy }),
    db.restaurantStaffProfile.findMany({ where, orderBy }),
    db.restaurantJobRole.findMany({ where, orderBy }),
    db.restaurantStaffJobRole.findMany({ where, orderBy }),
    db.restaurantStaffJobRoleAudit.findMany({ where, orderBy }),
    db.restaurantSopTemplate.findMany({ where, orderBy }),
    db.restaurantSopTemplateVersion.findMany({ where, orderBy }),
    db.restaurantSopTemplateStep.findMany({ where, orderBy }),
    db.restaurantSopAssignment.findMany({ where, orderBy }),
    db.restaurantSopOccurrence.findMany({ where, orderBy }),
    db.restaurantSopOccurrenceStep.findMany({ where, orderBy }),
    db.restaurantSopVerification.findMany({ where, orderBy }),
    db.pharmacySopRecordLink.findMany({ where, orderBy }),
    db.pharmacySopReworkNote.findMany({ where, orderBy }),
    db.pharmacySopSiteSetting.findMany({ where, orderBy }),
    db.restaurantSopEscalationPolicy.findMany({ where, orderBy }),
    db.restaurantSopEscalationStep.findMany({ where, orderBy }),
    db.restaurantJob.findMany({ where, orderBy }),
  ]);
}
