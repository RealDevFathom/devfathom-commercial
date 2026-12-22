import 'server-only';

import { can, subjectFromSession } from '@/lib/abac';
import { isRestaurantVertical } from '@/lib/vertical-catalog';
import { hasAllCapabilityAccess } from '@/lib/abac/owner-access';
import { auditRowBranchId } from '@/lib/audit-labels';
import { hasModule, resolveOrganizationEntitlements } from '@/lib/entitlements';
import { branchReach, SWITCHED_PATH_REACH } from '@/lib/pharmacy/branch-admission';
import { counterCapabilityDecision } from '@/lib/pharmacy/counter-capability';
import { approvalAuthenticatorPartySelect } from '@/lib/approval-authenticator-party';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TenantActor } from '@/lib/tenancy/tenant-actor';
import { auditActorBranches } from '@/server/audit-actor-branches';
import { cameraGatewayRuntime } from './camera-gateway-runtime';
import type { CameraBindingScope } from './mediamtx';

export type RecordingSource = 'audit' | 'sale';
export type RecordingRequest = { source: RecordingSource; id: string; cameraId?: string };

// Viewing a recording cannot grant access to its source. Resolve both the
// source's own permissions and camera reach again on every delivery.
export async function playbackBranches(
  db: ScopedDb,
  actor: TenantActor,
  source: RecordingSource
): Promise<string[]> {
  const { id: organizationId, vertical, isDemo } = actor.organization;
  const user = actor.session.user;
  if (
    actor.support ||
    isDemo ||
    !user?.id ||
    user.organizationId !== organizationId ||
    (vertical !== 'PHARMACY' && !isRestaurantVertical(vertical)) ||
    (source === 'sale' && vertical !== 'PHARMACY')
  )
    return [];
  const member = await db.user.findFirst({
    where: { id: user.id, organizationId },
    select: approvalAuthenticatorPartySelect(),
  });
  if (member?.status !== 'ACTIVE') return [];
  const subject = subjectFromSession(member);
  if (!(await can(subject, 'camera:playback', undefined, { db, source: 'REST' }))) return [];
  if (source === 'audit') {
    if (
      member.role !== 'ADMIN' ||
      !(await can(subject, 'admin:access', undefined, { db, source: 'REST' }))
    )
      return [];
  } else if (
    counterCapabilityDecision([
      ...member.permissionOverrides,
      ...(member.organizationRole?.permissions ?? []),
    ]) !== 'ALLOW'
  )
    return [];

  const modules = await resolveOrganizationEntitlements(organizationId, db);
  if (
    modules.vertical !== vertical ||
    modules.organizationId !== organizationId ||
    !hasModule(modules, vertical === 'PHARMACY' ? 'pharmacy-core' : 'restaurant-integrations') ||
    !hasModule(modules, source === 'audit' ? 'audit' : 'pharmacy-counter')
  )
    return [];

  if (vertical === 'PHARMACY') {
    const reach = await branchReach(
      db,
      { organizationId, actorId: user.id },
      undefined,
      SWITCHED_PATH_REACH
    );
    if (source === 'sale') return reach.branchIds;
    // A personal all-branches grant doesn't widen the audit log.
    const audit = await auditActorBranches(db, organizationId, user.id);
    return audit.all
      ? reach.branchIds
      : reach.branchIds.filter((id) => audit.branchIds.includes(id));
  }

  let assigned: string[] | undefined;
  if (!hasAllCapabilityAccess(member)) {
    const profiles = await db.restaurantStaffProfile.findMany({
      where: { organizationId, userId: user.id, status: 'ACTIVE' },
      take: 2,
      select: {
        primaryBranchId: true,
        jobRoles: {
          where: { organizationId, jobRole: { organizationId, active: true } },
          select: { branchId: true },
        },
        directCapabilityGrants: {
          where: { organizationId, effect: 'ALLOW' },
          select: { branchId: true },
        },
      },
    });
    if (profiles.length !== 1) return [];
    const profile = profiles[0];
    assigned = [
      ...(profile.primaryBranchId ? [profile.primaryBranchId] : []),
      ...profile.jobRoles.map((row) => row.branchId),
      ...profile.directCapabilityGrants.map((row) => row.branchId),
    ];
  }
  const branches = await db.restaurantBranch.findMany({
    where: { organizationId, active: true, ...(assigned ? { id: { in: assigned } } : {}) },
    select: { id: true },
  });
  return branches.map((branch) => branch.id);
}

function field(data: unknown, key: string) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const value = (data as Record<string, unknown>)[key];
  return typeof value === 'string' && value ? value : null;
}

async function playbackEvent(
  db: ScopedDb,
  organizationId: string,
  branches: string[],
  actorIsPharmacy: boolean,
  input: RecordingRequest
) {
  if (!branches.length) return null;
  const where = { organizationId, id: input.id };
  if (input.source === 'sale') {
    const sale = await db.pharmacySale.findFirst({
      where: { ...where, branchId: { in: branches }, status: 'COMPLETED' },
      select: { branchId: true, completedAt: true, receiptDeviceId: true },
    });
    return sale?.completedAt
      ? { branchId: sale.branchId, at: sale.completedAt, deviceId: sale.receiptDeviceId }
      : null;
  }
  const row = await db.auditLog.findFirst({
    where,
    select: {
      action: true,
      createdAt: true,
      metadata: true,
      input: true,
      outcome: true,
      targetType: true,
      targetId: true,
    },
  });
  if (!row) return null;
  const branchId = auditRowBranchId(row);
  if (!branchId || !branches.includes(branchId)) return null;
  let deviceId =
    field(row.metadata, 'deviceId') ??
    field(row.metadata, 'counterDeviceId') ??
    field(row.input, 'deviceId') ??
    field(row.input, 'terminalId');
  // A return can use a different till from the original sale. Grouped returns
  // skip the raw input, so older rows without a till use the branch counter.
  if (
    actorIsPharmacy &&
    (row.action === 'pharmacySales.returnAndRefund' || row.action === 'pharmacySales.returnLines')
  ) {
    if (row.input && typeof row.input === 'object' && 'refund' in row.input)
      deviceId ??= field(row.input.refund, 'deviceId');
    return { branchId, at: row.createdAt, deviceId };
  }
  const saleId =
    (row.targetType === 'PharmacySale' ? row.targetId : null) ??
    field(row.metadata, 'saleId') ??
    field(row.input, 'saleId');
  if (actorIsPharmacy && !deviceId && saleId) {
    const sale = await db.pharmacySale.findFirst({
      where: { organizationId, branchId, id: saleId },
      select: { receiptDeviceId: true },
    });
    deviceId = sale?.receiptDeviceId ?? null;
  }
  return { branchId, at: row.createdAt, deviceId };
}

export async function playbackState(db: ScopedDb, actor: TenantActor, input: RecordingRequest) {
  const organizationId = actor.organization.id;
  const branches = await playbackBranches(db, actor, input.source);
  const pharmacy = actor.organization.vertical === 'PHARMACY';
  const event = await playbackEvent(db, organizationId, branches, pharmacy, input);
  if (!event) return null;
  const { branchId, at, deviceId } = event;
  const where = { organizationId, branchId };
  const cameraQuery = {
    where: { ...where, enabled: true },
    select: { id: true, name: true, gatewayId: true, preset: true },
    orderBy: { id: 'asc' },
  } as const;
  const gatewayWhere = { ...where, status: 'ACTIVE', revokedAt: null } as const;
  const cameras = pharmacy
    ? await db.camera.findMany({
        ...cameraQuery,
        select: { ...cameraQuery.select, counterEvidence: true },
      })
    : await db.restaurantCamera.findMany(cameraQuery);
  const gateways = pharmacy
    ? await db.cameraGateway.findMany({ where: gatewayWhere, select: { id: true, baseUrl: true } })
    : await db.restaurantCameraGateway.findMany({
        where: gatewayWhere,
        select: { id: true, baseUrl: true },
      });
  const choices = cameras
    .flatMap((camera, index) => {
      const gateway = gateways.find((g) => g.id === camera.gatewayId);
      if (!gateway) return [];
      const scope: CameraBindingScope = {
        organizationId,
        branchId,
        cameraId: camera.id,
        gatewayId: gateway.id,
        baseUrl: gateway.baseUrl,
        vertical: pharmacy ? 'pharmacy' : 'restaurant',
      };
      const settings =
        cameraGatewayRuntime.mode === 'mediamtx'
          ? cameraGatewayRuntime.transport.recordingSettings(scope)
          : null;
      const counter =
        camera.preset === 'COUNTER' || ('counterEvidence' in camera && camera.counterEvidence);
      const rank =
        deviceId && settings?.counterDeviceId === deviceId
          ? 0
          : counter && !settings?.counterDeviceId
            ? 1
            : counter
              ? 2
              : 3;
      return [
        {
          id: camera.id,
          // Legacy display names sometimes contained connection details.
          name: /[:@/]|(?:\d{1,3}\.){3}\d{1,3}/.test(camera.name)
            ? 'Camera ' + (index + 1)
            : camera.name,
          scope,
          rank,
          retentionDays: settings?.retentionDays,
          offset: settings?.clockOffsetSeconds ?? 0,
          configured: settings?.configured ?? false,
        },
      ];
    })
    .sort((a, b) => a.rank - b.rank || Number(b.configured) - Number(a.configured));
  const camera = input.cameraId ? choices.find((c) => c.id === input.cameraId) : choices[0];
  if (input.cameraId && !camera) return null;
  return { at, branchId, camera, choices: choices.map(({ id, name }) => ({ id, name })) };
}
