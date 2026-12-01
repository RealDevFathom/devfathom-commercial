// @vitest-environment node
import { expect, it, vi } from 'vitest';
const ran = vi.hoisted(() => vi.fn(async () => ({ processed: 1 })));
vi.mock('@/lib/pharmacy/migration/starter-worker', () => {
  throw new Error('Synthetic invalid package');
});
vi.mock('@/lib/platform/jobs', () => ({ processPlatformJobs: ran }));
vi.mock('@/lib/pharmacy/churn-scoring', () => ({ processDueChurnScoring: ran }));
vi.mock('@/lib/pharmacy/drap-recall-feed-job', () => ({ processDueDrapRecallFeed: ran }));
vi.mock('@/lib/pharmacy/owner-digest', () => ({ processDueOwnerDigests: ran }));
vi.mock('@/lib/pharmacy/loyalty-expiry', () => ({ processDuePharmacyLoyaltyExpiries: ran }));
vi.mock('@/lib/pharmacy/refill-cycle-job', () => ({ processDueRefillSubscriptionCycles: ran }));
vi.mock('@/lib/pharmacy/card-terminal/sweep', () => ({ processDueCardTerminalRecovery: ran }));
it('authenticates before dispatch and completes unrelated scheduled jobs with an invalid starter package', async () => {
  vi.stubEnv('CRON_SECRET', 'synthetic-local-test');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const { POST } = await import('./route');
    const url = 'http://localhost/api/platform/jobs/process';
    expect((await POST(new Request(url, { method: 'POST' }))).status).toBe(401);
    expect(ran).not.toHaveBeenCalled();
    const response = await POST(
      new Request(url, {
        method: 'POST',
        headers: { authorization: 'Bearer synthetic-local-test' },
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      starterImports: { processed: 0, failed: 1 },
      ownerDigests: { processed: 1 },
    });
    expect(ran).toHaveBeenCalledTimes(7);
    expect(log).toHaveBeenCalledExactlyOnceWith('Starter catalogue worker unavailable.');
  } finally {
    log.mockRestore();
    vi.unstubAllEnvs();
  }
});
