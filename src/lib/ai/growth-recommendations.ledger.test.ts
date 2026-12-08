import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ config: vi.fn(), model: vi.fn(), generate: vi.fn() }));
vi.mock('./provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./provider')>()),
  readAIConfig: mocks.config,
  readAIAvailability: () => ({ available: true, provider: 'auto' }),
  createAIModel: mocks.model,
}));
vi.mock('ai', async () => ({
  ...(await vi.importActual<typeof import('ai')>('ai')),
  generateText: mocks.generate,
  Output: { object: vi.fn((x) => x) },
}));
import { generateGrowthRecommendations, type GrowthInput } from './growth-recommendations';

const facts: GrowthInput = {
  vertical: 'PHARMACY',
  currency: 'PKR',
  current: { from: '2026-09-01T00:00:00Z', cutoff: '2026-10-01T00:00:00Z' },
  comparison: { from: '2026-08-01T00:00:00Z', cutoff: '2026-09-01T00:00:00Z' },
  facts: [
    {
      ref: 'e1',
      metric: 'receipt_count',
      value: '20',
      period: 'CURRENT',
      cohortSize: 10,
      coverage: 'COMPLETE',
      freshAt: '2026-10-01T00:00:00Z',
    },
  ],
  actions: [{ ref: 'a1', kind: 'RETAIL_REVIEW' }],
};
const output = {
  recommendations: [
    {
      evidenceRefs: ['e1'],
      actionRef: 'a1',
      hypothesis: 'REVIEW_RETAIL',
      limitations: ['OBSERVATIONAL'],
    },
  ],
};

beforeEach(() => {
  vi.stubEnv('AI_PROVIDER', 'auto');
  vi.resetAllMocks();
  mocks.config.mockReturnValue({ provider: 'auto', model: 'auto' });
  mocks.model.mockReturnValue({ provider: 'auto', modelId: 'auto:standard', model: {} });
});

describe('growth recommendation ledger attribution', () => {
  it('passes the organisation to the model and stores the provider that answered', async () => {
    mocks.generate.mockResolvedValue({
      finishReason: 'stop',
      output,
      providerMetadata: { devfathomRouting: { provider: 'anthropic', modelId: 'claude-test-1' } },
    });
    const result = await generateGrowthRecommendations(facts, { organizationId: 'org-a' });
    expect(result.status).toBe('READY');
    expect(mocks.model).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ feature: 'growth-recommendations', organizationId: 'org-a' })
    );
    expect(result.provider).toBe('anthropic');
    expect(result.model).toBe('claude-test-1');
  });

  it('passes the branch to the model when one is known', async () => {
    mocks.generate.mockResolvedValue({ finishReason: 'stop', output });
    await generateGrowthRecommendations(facts, { organizationId: 'org-a', branchId: 'branch-1' });
    expect(mocks.model).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: 'org-a', branchId: 'branch-1' })
    );
  });

  it('stores null provider and model, meaning unknown, when no routing metadata comes back', async () => {
    mocks.generate.mockResolvedValue({ finishReason: 'stop', output });
    const result = await generateGrowthRecommendations(facts, { organizationId: 'org-a' });
    expect(result.status).toBe('READY');
    expect(result.provider).toBeNull();
    expect(result.model).toBeNull();
  });

  it('never records the auto selector as the provider', async () => {
    mocks.generate.mockResolvedValue({ finishReason: 'length', output: null });
    const result = await generateGrowthRecommendations(facts, { organizationId: 'org-a' });
    expect(result.provider).not.toBe('auto');
    expect(result.model).not.toBe('auto');
  });
});
