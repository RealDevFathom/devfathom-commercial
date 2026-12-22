// @vitest-environment node
import sharp from 'sharp';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  reach: vi.fn(),
  can: vi.fn(),
  put: vi.fn(),
  read: vi.fn(),
  remove: vi.fn(),
  audit: vi.fn(),
  day: vi.fn(),
  payment: vi.fn(),
  form: vi.fn(),
  bind: vi.fn(),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.actor }));
vi.mock('@/lib/abac', () => ({ can: mocks.can, subjectFromSession: (user: unknown) => user }));
vi.mock('@/lib/storage', () => ({
  putUpload: mocks.put,
  getUpload: mocks.read,
  deleteUpload: mocks.remove,
}));
vi.mock('@/lib/pharmacy/branch-admission', () => ({ branchReach: mocks.reach }));
vi.mock('@/server/audit', () => ({ categoryForPath: () => 'Pharmacy', recordAudit: mocks.audit }));
vi.mock('@/lib/pharmacy/settlement', () => ({
  requirePharmacyDayOpen: mocks.day,
  pharmacyDayClosedForTrading: mocks.day,
  PharmacySettlementError: class extends Error {
    reason = 'DAY_CLOSED';
  },
}));
vi.mock('@/lib/uploads/multipart-request', () => ({
  uploadMethodResponse: vi.fn(),
  uploadPost:
    (handler: (request: Request, read: typeof mocks.form) => Promise<Response>) =>
    (request: Request) =>
      handler(request, mocks.form),
}));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  withTenantDb: (_org: string, work: (db: unknown) => Promise<unknown>) =>
    work({
      pharmacyTender: { findFirst: mocks.payment },
      uploadedFile: {
        findFirst: async () => ({ id: 'upload', uploadedById: 'cashier', ownerType: null }),
        create: vi.fn(),
        updateMany: async () => ({ count: 1 }),
        update: mocks.bind,
      },
    }),
}));
import { PharmacySettlementError } from '@/lib/pharmacy/settlement';
import { GET } from './route';
import { POST } from './upload/route';

const request = new Request('https://local.test/api/pharmacy/payment-photo?tender=t1', {
  headers: { origin: 'https://local.test' },
});
const actor = (id = 'cashier') => ({
  organization: { id: 'org' },
  session: { user: { id, organizationId: 'org' } },
});
const photo = { ownerId: 't1', ownerType: 'PHARMACY_PAYMENT_PHOTO', name: 'first.jpg' };
const payment = {
  id: 't1',
  branchId: 'branch',
  actorId: 'cashier',
  businessDate: new Date(),
  paymentPhoto: photo,
};
function setFile(bytes: Uint8Array) {
  const form = new FormData();
  form.set('file', new File([new Uint8Array(bytes)], 'test.png', { type: 'image/png' }));
  mocks.form.mockResolvedValue(form);
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.actor.mockResolvedValue(actor());
  mocks.reach.mockResolvedValue({ branchIds: ['branch'], reason: null });
  mocks.payment.mockResolvedValue(payment);
  mocks.read.mockResolvedValue(Buffer.from('proof'));
  mocks.remove.mockResolvedValue(undefined);
});
it('requires a signed-in cashier in the right branch before reading the upload or image', async () => {
  mocks.actor.mockResolvedValueOnce(null);
  expect((await POST(request)).status).toBe(401);
  mocks.actor.mockResolvedValue(actor('manager'));
  mocks.can.mockResolvedValue(true);
  mocks.reach.mockResolvedValue({ branchIds: ['elsewhere'] });
  expect((await POST(request)).status).toBe(404);
  expect((await GET(request)).status).toBe(404);
  expect(mocks.form).not.toHaveBeenCalled();
  expect(mocks.read).not.toHaveBeenCalled();
});
it('refuses support before reading a payment, a photo or the upload body', async () => {
  const { organization, session } = actor();
  mocks.actor.mockResolvedValue({
    organization,
    session: { user: { ...session.user, isSupportSession: true } },
  });
  expect((await GET(request)).status).toBe(404);
  expect((await POST(request)).status).toBe(404);
  expect(mocks.payment).not.toHaveBeenCalled();
  expect(mocks.form).not.toHaveBeenCalled();
  expect(mocks.read).not.toHaveBeenCalled();
});
it('allows the taker, branch manager, finance reader and owner but not other cashiers', async () => {
  expect((await GET(request)).status).toBe(200);
  mocks.actor.mockResolvedValue(actor('other'));
  expect((await GET(request)).status).toBe(404);
  mocks.can.mockResolvedValueOnce(true);
  expect((await GET(request)).status).toBe(200);
  mocks.can.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect((await GET(request)).status).toBe(200);
  mocks.reach.mockResolvedValueOnce({ branchIds: ['branch'], reason: 'owner' });
  expect((await GET(request)).status).toBe(200);
  mocks.payment.mockResolvedValue({ ...payment, paymentPhoto: { ...photo, ownerId: 'another' } });
  mocks.actor.mockResolvedValue(actor());
  expect((await GET(request)).status).toBe(404);
  expect(mocks.read).toHaveBeenCalledTimes(4);
});
it('rejects oversized and mislabeled images before storage', async () => {
  setFile(new Uint8Array(10 * 1024 * 1024 + 1));
  expect((await POST(request)).status).toBe(413);
  setFile(Buffer.from('not-a-photo'));
  expect((await POST(request)).status).toBe(415);
  expect(mocks.put).not.toHaveBeenCalled();
});
it('re-encodes the payment evidence, binds it to the recorded tender and cleans up after a concurrent close', async () => {
  setFile(
    await sharp({ create: { width: 6, height: 4, channels: 3, background: 'white' } })
      .png()
      .toBuffer()
  );
  expect((await POST(request)).status).toBe(204);
  const bytes = mocks.put.mock.calls[0]![2];
  expect((await sharp(bytes).metadata()).format).toBe('jpeg');
  expect(mocks.bind).toHaveBeenCalledWith(
    expect.objectContaining({ data: { activePaymentTenderId: 't1' } })
  );
  mocks.day.mockRejectedValueOnce(new PharmacySettlementError('DAY_CLOSED'));
  expect((await POST(request)).status).toBe(409);
  expect(mocks.remove).toHaveBeenCalledTimes(1);
  expect(mocks.bind).toHaveBeenCalledTimes(1);
});
it('audits removal and refuses changes after day close', async () => {
  const body = new FormData();
  body.set('operation', 'remove');
  mocks.form.mockResolvedValue(body);
  expect((await POST(request)).status).toBe(204);
  expect(mocks.audit).toHaveBeenCalledWith(
    expect.objectContaining({ operation: 'DELETE', actorId: 'cashier', targetId: 't1' }),
    expect.anything()
  );
  mocks.day.mockRejectedValueOnce(new PharmacySettlementError('DAY_CLOSED'));
  expect((await POST(request)).status).toBe(409);
  expect(mocks.audit).toHaveBeenCalledTimes(1);
});
