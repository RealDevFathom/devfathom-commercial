// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest';
import { MAX_PRESCRIPTION_FILE_BYTES } from '@/lib/pharmacy/prescription-files';
import { POST } from './route';

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  persist: vi.fn(),
  discard: vi.fn(),
  submit: vi.fn(),
  limit: vi.fn(),
  licensed: vi.fn(),
  audit: vi.fn(),
  afterCommit: vi.fn(),
}));
vi.mock('@/lib/tenancy/host', () => ({
  requestHost: () => 'tenant.example.test',
  resolveOrganizationForRequest: async () => ({ id: 'org', status: 'ACTIVE' }),
  isTenantLifecycleAccessible: () => true,
}));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: async (_org: string, run: (db: unknown) => Promise<unknown>) => {
    const result = await run({
      pharmacyCustomer: { findFirst: async () => ({ patientId: 'patient' }) },
      auditLog: { create: mocks.audit },
    });
    // Stands for the commit and anything after the body: it runs only once the body finished.
    await mocks.afterCommit();
    return result;
  },
}));
vi.mock('@/lib/entitlements', () => ({
  resolveOrganizationEntitlements: async () => ({}),
  hasModule: mocks.licensed,
}));
vi.mock('@/lib/rate-limit', () => ({
  clientIp: () => 'fixture',
  rateLimit: mocks.limit,
}));
vi.mock('@/lib/uploads/large-upload-slot', () => ({ acquireLargeUploadSlot: vi.fn() }));
vi.mock('@/lib/pharmacy/customer-portal', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/customer-portal')>()),
  readPortalSession: mocks.session,
  createPortalRequest: mocks.submit,
}));
vi.mock('@/lib/pharmacy/prescription-files', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/prescription-files')>()),
  persistPrescriptionFile: mocks.persist,
  discardPrescriptionFile: mocks.discard,
}));

function request(size: number) {
  const form = new FormData();
  form.set('file', new File([new Uint8Array(size)], 'photo.png', { type: 'image/png' }));
  form.set('note', 'test note');
  return new Request('https://tenant.example.test/api/pharmacy/portal/prescription-upload', {
    method: 'POST',
    headers: { host: 'tenant.example.test', origin: 'https://tenant.example.test' },
    body: form,
  });
}

const session = {
  sessionId: 'session',
  customerId: 'customer',
  organizationId: 'org',
  branchId: 'main',
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.licensed.mockReturnValue(true);
  mocks.session.mockResolvedValue(session);
  mocks.limit.mockResolvedValue({ ok: true });
  mocks.persist.mockResolvedValue({ sourceFileRef: '/fixture' });
  mocks.submit.mockResolvedValue({ id: 'request' });
  mocks.audit.mockResolvedValue({});
  mocks.discard.mockResolvedValue(undefined);
});

it('uses multipart to store the full 5 MB photo through the existing prescription store', async () => {
  const response = await POST(request(5 * 1024 * 1024));
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Security-Policy')).toContain("'nonce-");
  expect(mocks.session).toHaveBeenCalledTimes(2);
  expect(mocks.limit).toHaveBeenCalledWith('pharmacy-portal:request-ip:fixture', 20, 600_000);
  expect(mocks.persist).toHaveBeenCalledExactlyOnceWith('org', 'portal-customer:customer', {
    patientId: 'patient',
    contentType: 'image/png',
    dataBase64: expect.any(String),
  });
  expect(Buffer.from(mocks.persist.mock.calls[0]![2].dataBase64, 'base64').length).toBe(
    5 * 1024 * 1024
  );
  expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(expect.anything(), session, {
    kind: 'RX_ORDER',
    prescriptionFileRef: '/fixture',
    note: 'test note',
  });
});

it('rejects a photo over the upload limit', async () => {
  const response = await POST(request(MAX_PRESCRIPTION_FILE_BYTES + 1));
  expect(response.status).toBe(413);
  expect(await response.json()).toEqual({
    ok: false,
    message: 'The photo must be 5 MB or smaller.',
  });
  expect(mocks.persist).not.toHaveBeenCalled();
});

it.each([true, false])(
  'returns the same signed-out response after rate limiting (licensed: %s)',
  async (licensed) => {
    mocks.licensed.mockReturnValue(licensed);
    mocks.session.mockResolvedValue(null);
    const incoming = request(8);
    const response = await POST(incoming);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, message: 'Please sign in again.' });
    expect(incoming.bodyUsed).toBe(false);
    expect(mocks.limit).toHaveBeenCalledExactlyOnceWith(
      'pharmacy-portal:request-ip:fixture',
      20,
      600_000
    );
    expect(mocks.persist).not.toHaveBeenCalled();
  }
);

it.each([true, false])(
  'returns a rate limit before tenant or session lookup (licensed: %s)',
  async (licensed) => {
    mocks.licensed.mockReturnValue(licensed);
    mocks.session.mockResolvedValue(null);
    mocks.limit.mockResolvedValue({ ok: false, retryAfter: 30 });
    const incoming = request(8);
    const response = await POST(incoming);
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('30');
    expect(incoming.bodyUsed).toBe(false);
    expect(mocks.licensed).not.toHaveBeenCalled();
    expect(mocks.session).not.toHaveBeenCalled();
  }
);

it('does not store a photo if the portal session was revoked while uploading', async () => {
  mocks.session.mockResolvedValueOnce(session).mockResolvedValueOnce(null);
  expect((await POST(request(8))).status).toBe(401);
  expect(mocks.persist).not.toHaveBeenCalled();
  expect(mocks.submit).not.toHaveBeenCalled();
});

it('writes one audit row for the accepted upload without file contents or health details', async () => {
  expect((await POST(request(8))).status).toBe(200);
  expect(mocks.audit).toHaveBeenCalledExactlyOnceWith({
    data: expect.objectContaining({
      organizationId: 'org',
      actorType: 'ANONYMOUS',
      actorName: 'portal-customer:customer',
      source: 'REST_API',
      category: 'PHARMACY',
      operation: 'CREATE',
      action: 'pharmacyPortal.uploadPrescription',
      targetType: 'PharmacyCustomerPortalRequest',
      targetId: 'request',
      metadata: { branchId: 'main', customerId: 'customer', kind: 'RX_ORDER' },
    }),
  });
  const text = JSON.stringify(mocks.audit.mock.calls[0]);
  expect(text).not.toContain('test note');
  expect(text).not.toContain('/fixture');
});

it('writes no audit row when the upload is refused', async () => {
  mocks.session.mockResolvedValueOnce(session).mockResolvedValueOnce(null);
  await POST(request(8));
  expect(mocks.audit).not.toHaveBeenCalled();
});

it('fails the upload when the audit write is rejected', async () => {
  mocks.audit.mockRejectedValueOnce(new Error('audit unavailable'));
  // The audit row shares the request's transaction, so its failure propagates out of the
  // transaction callback (rolling the request back) and the route never answers success.
  await expect(POST(request(8))).rejects.toThrow('audit unavailable');
  expect(mocks.audit).toHaveBeenCalledTimes(1);
});

it('deletes exactly the stored photo when the transaction fails after it was stored', async () => {
  mocks.audit.mockRejectedValueOnce(new Error('audit unavailable'));
  await expect(POST(request(8))).rejects.toThrow('audit unavailable');
  expect(mocks.discard).toHaveBeenCalledExactlyOnceWith('org', '/fixture');
});

it('deletes the stored photo when creating the request fails', async () => {
  mocks.submit.mockRejectedValueOnce(new Error('request unavailable'));
  await expect(POST(request(8))).rejects.toThrow('request unavailable');
  expect(mocks.discard).toHaveBeenCalledExactlyOnceWith('org', '/fixture');
});

it('keeps the stored photo when the upload succeeds', async () => {
  expect((await POST(request(8))).status).toBe(200);
  expect(mocks.discard).not.toHaveBeenCalled();
});

it('keeps the stored photo when something fails after the transaction body finished', async () => {
  mocks.afterCommit.mockRejectedValueOnce(new Error('commit acknowledgement lost'));
  await expect(POST(request(8))).rejects.toThrow('commit acknowledgement lost');
  expect(mocks.discard).not.toHaveBeenCalled();
});

it('does not mask the original error when the cleanup delete fails, and logs no patient detail', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.audit.mockRejectedValueOnce(new Error('audit unavailable'));
  mocks.discard.mockRejectedValueOnce(new Error('disk gone /fixture'));
  await expect(POST(request(8))).rejects.toThrow('audit unavailable');
  expect(mocks.discard).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(log.mock.calls)).not.toContain('/fixture');
  log.mockRestore();
});
