import 'server-only';

import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';

import type { PharmacyShop } from '@/generated/prisma/client';
import { classifyHost, configuredDefaultHosts } from '@/lib/tenancy/host-routing';

const verificationPrefix = '_devfathom-verification.';
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read') }),
  z.strictObject({ action: z.literal('connect'), host: z.string() }),
  z.strictObject({ action: z.literal('check'), claimId: z.uuid() }),
  z.strictObject({
    action: z.literal('disconnect'),
    claimId: z.uuid(),
    confirmed: z.literal(true),
  }),
]);

export type DomainCommand = z.infer<typeof command>;

// Trusted server inputs, separate from every owner-supplied command. Denied access is null.
export type DomainScope = {
  ownerOrganizationId: string;
  shop: Pick<PharmacyShop, 'organizationId' | 'shopKey' | 'enabled'> | null;
} | null;

type PreviewEvidence = {
  // Explicitly clear of app domains (including pending ones) and deployments. Missing = unknown.
  hosts: ReadonlyMap<string, 'available' | 'occupied'>;
  // Fully qualified record name -> TXT answers, each made up of DNS character strings.
  txt: ReadonlyMap<string, readonly (readonly string[])[]>;
};

type TxtRecord = { type: 'TXT'; name: string; value: string };
type Claim = {
  id: string;
  host: string;
  organizationId: string;
  shopKey: string;
  record: TxtRecord;
  lastCheck: 'TXT_PENDING' | 'TXT_MISMATCH' | 'HTTPS_PENDING';
};

export type DomainView =
  | { status: 'UNAVAILABLE'; claimId?: string }
  | { status: 'DISCONNECTED'; error?: 'INVALID_HOST' | 'DOMAIN_UNAVAILABLE' }
  | { status: 'TXT_PENDING' | 'TXT_MISMATCH'; host: string; claimId: string; record: TxtRecord }
  | { status: 'HTTPS_PENDING'; host: string; claimId: string };

function customHost(input: unknown) {
  // Validate BEFORE classifyHost strips ports, brackets and forwarded host lists.
  if (
    typeof input !== 'string' ||
    input.length > 254 ||
    !/^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}\.?$/.test(input)
  ) {
    return null;
  }
  const result = classifyHost(input);
  const { host } = result;
  if (
    result.kind !== 'tenant' ||
    result.slug !== undefined ||
    configuredDefaultHosts().has(host) ||
    /\.(localhost|local|internal)$/.test(host) ||
    verificationPrefix.length + host.length > 253
  ) {
    return null;
  }
  return host;
}

function verificationStatus(record: TxtRecord, evidence: PreviewEvidence) {
  const answers = evidence.txt.get(record.name);
  if (!answers?.length) return 'TXT_PENDING';
  // A single exact challenge, possibly split across chunks. Never concatenate separate answers.
  const [chunks] = answers;
  const expected = record.value;
  if (
    answers.length !== 1 ||
    chunks.length > expected.length ||
    chunks.some((part) => typeof part !== 'string' || part.length > expected.length) ||
    chunks.join('') !== expected
  ) {
    return 'TXT_MISMATCH';
  }
  return 'HTTPS_PENDING';
}

/**
 * One isolated synthetic snapshot shared by its test tenants. No process-wide registry,
 * network, provider job, organization-domain write or public tenant resolution.
 */
export function createDomainSetupPreview(evidence: PreviewEvidence) {
  const claims = new Map<string, Claim>();

  function manage(scope: DomainScope, input: unknown): DomainView {
    const shop = scope?.shop;
    const parsed = command.safeParse(input);
    if (
      !parsed.success ||
      !shop?.organizationId ||
      !shop.shopKey ||
      shop.enabled !== false ||
      shop.organizationId !== scope?.ownerOrganizationId
    ) {
      return { status: 'UNAVAILABLE' };
    }

    const request = parsed.data;
    const claim = claims.get(shop.organizationId);
    if (!claim) {
      if (request.action === 'read') return { status: 'DISCONNECTED' };
      if (request.action !== 'connect') return { status: 'UNAVAILABLE' };
      const host = customHost(request.host);
      if (!host) return { status: 'DISCONNECTED', error: 'INVALID_HOST' };
      if (evidence.hosts.get(host) !== 'available') {
        return { status: 'DISCONNECTED', error: 'DOMAIN_UNAVAILABLE' };
      }
      for (const other of claims.values()) {
        if (other.host === host || other.shopKey === shop.shopKey) {
          return { status: 'DISCONNECTED', error: 'DOMAIN_UNAVAILABLE' };
        }
      }

      const record: TxtRecord = {
        type: 'TXT',
        name: verificationPrefix + host,
        value: randomBytes(24).toString('base64url'),
      };
      const id = randomUUID();
      claims.set(shop.organizationId, {
        id,
        host,
        organizationId: shop.organizationId,
        shopKey: shop.shopKey,
        record,
        lastCheck: 'TXT_PENDING',
      });
      return { status: 'TXT_PENDING', host, claimId: id, record: { ...record } };
    }

    if (
      claim.shopKey !== shop.shopKey ||
      claim.organizationId !== shop.organizationId ||
      request.action === 'connect' ||
      ('claimId' in request && request.claimId !== claim.id)
    ) {
      return { status: 'UNAVAILABLE' };
    }
    // The original owner can still roll back if host configuration changes.
    if (request.action === 'disconnect') {
      claims.delete(shop.organizationId);
      return { status: 'DISCONNECTED' };
    }
    if (customHost(claim.host) !== claim.host || evidence.hosts.get(claim.host) !== 'available') {
      // Only the scoped owner's fresh read can recover the ID for confirmed removal.
      return request.action === 'read'
        ? { status: 'UNAVAILABLE', claimId: claim.id }
        : { status: 'UNAVAILABLE' };
    }
    // Reads may withhold an outdated match, but only an explicit check may establish one.
    const status =
      request.action === 'check' || claim.lastCheck === 'HTTPS_PENDING'
        ? verificationStatus(claim.record, evidence)
        : claim.lastCheck;
    if (request.action === 'check') claim.lastCheck = status;
    const identity = { host: claim.host, claimId: claim.id };
    return status === 'HTTPS_PENDING'
      ? { status, ...identity }
      : { status, ...identity, record: { ...claim.record } };
  }

  // Owner diagnostics only. Never infer a shop from a hostname or return routing authority.
  function inspectHost(scope: DomainScope, input: string | null | undefined) {
    const host = customHost(input);
    if (!host) return null;
    const view = manage(scope, { action: 'read' });
    if (view.status !== 'HTTPS_PENDING' || view.host !== host) return null;
    return { host, status: view.status, publicAccess: false } as const;
  }

  return { manage, inspectHost };
}
