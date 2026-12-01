// @vitest-environment node
import { expect, it, vi } from 'vitest';
const check = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: async () => ({
    session: { user: { id: 'owner', organizationId: 'org' } },
    organization: { id: 'org' },
  }),
}));
vi.mock('@/server/trpc', () => ({
  createTRPCContext: async () => ({ entitlements: { organizationId: 'org' } }),
  assertCapabilities: check,
}));
vi.mock('@/lib/entitlements', () => ({ hasModule: () => true }));
vi.mock('@/server/routers/pharmacy-owner-import', () => ({
  pharmacyOwnerImportRouter: {
    createCaller: () => ({ options: async () => ({ branches: [{ id: 'branch' }] }) }),
  },
}));
import { handlePreparedUpload } from './abuzar-http';

it.each([
  ['/api/upload?purpose=pharmacy-abuzar', true],
  ['/api/pharmacy/abuzar-import', false],
] as const)(
  'checks stock permissions under the actual REST upload path %s',
  async (path, commit) => {
    const form = new FormData();
    form.set(
      'selection',
      JSON.stringify({
        step: 'stock',
        sourceBranch: 'B1',
        branchId: 'branch',
        addToExisting: false,
        ...(commit && { confirmed: 'a'.repeat(64) }),
      })
    );
    const req = new Request('https://example.test' + path, {
      method: 'POST',
      body: form,
      headers: { origin: 'https://example.test' },
    });
    await handlePreparedUpload(req, async () => form);
    expect(check).toHaveBeenLastCalledWith(
      expect.anything(),
      path,
      commit ? 'mutation' : 'query',
      ['admin:access', 'reports:financial', 'pharmacy:inventory'],
      undefined,
      'REST'
    );
  }
);
