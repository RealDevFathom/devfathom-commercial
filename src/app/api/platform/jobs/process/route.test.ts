import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  processPlatformJobs: vi.fn(),
  processDueOwnerDigests: vi.fn(),
  processDueResignationOffboarding: vi.fn(),
}));

vi.mock('@/lib/platform/jobs', () => ({ processPlatformJobs: mocks.processPlatformJobs }));
vi.mock('@/lib/pharmacy/owner-digest', () => ({
  processDueOwnerDigests: mocks.processDueOwnerDigests,
}));
vi.mock('@/lib/resignation-offboarding', () => ({
  processDueResignationOffboarding: mocks.processDueResignationOffboarding,
}));

vi.mock('@/lib/pharmacy/churn-scoring', () => ({ processDueChurnScoring: vi.fn() }));
vi.mock('@/lib/pharmacy/drap-recall-feed-job', () => ({ processDueDrapRecallFeed: vi.fn() }));
vi.mock('@/lib/pharmacy/loyalty-expiry', () => ({ processDuePharmacyLoyaltyExpiries: vi.fn() }));
vi.mock('@/lib/pharmacy/refill-cycle-job', () => ({ processDueRefillSubscriptionCycles: vi.fn() }));
vi.mock('@/lib/pharmacy/card-terminal/sweep', () => ({ processDueCardTerminalRecovery: vi.fn() }));
vi.mock('@/lib/pharmacy/provider-refund-recovery', () => ({
  processDueProviderRefundRecovery: vi.fn(),
}));
import { POST } from './route';

describe('platform job processor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('CRON_SECRET', 'test-secret');
    mocks.processPlatformJobs.mockResolvedValue({ processed: 2 });
    mocks.processDueOwnerDigests.mockResolvedValue({ sent: 1 });
    mocks.processDueResignationOffboarding.mockResolvedValue({ offboarded: 1 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not process a schedule without cron authentication', async () => {
    const response = await POST(
      new Request('http://localhost/api/platform/jobs/process', { method: 'POST' })
    );
    expect(response.status).toBe(401);
    expect(mocks.processDueResignationOffboarding).not.toHaveBeenCalled();
  });

  it('runs resignation offboarding as part of an authenticated cron request', async () => {
    const response = await POST(
      new Request('http://localhost/api/platform/jobs/process', {
        method: 'POST',
        headers: {
          authorization: 'Bearer test-secret',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ maxJobs: 10 }),
      })
    );

    expect(response.status).toBe(200);
    expect(mocks.processPlatformJobs).toHaveBeenCalledWith(10);
    expect(mocks.processDueOwnerDigests).toHaveBeenCalledWith(expect.any(Date), 10);
    expect(mocks.processDueResignationOffboarding).toHaveBeenCalledWith(expect.any(Date), 10);
    await expect(response.json()).resolves.toEqual({
      processed: 2,
      ownerDigests: { sent: 1 },
      resignationOffboarding: { offboarded: 1 },
    });
  });
});
