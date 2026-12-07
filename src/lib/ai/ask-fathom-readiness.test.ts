import { afterEach, describe, expect, it, vi } from 'vitest';

import { readAskFathomAvailability } from './ask-fathom-settings';
import { __setRouterDependenciesForTests, type RouterDependencies } from './router';
import type { StoredAISettings } from './spend';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const db = {
  organization: { findUnique: async () => ({ id: 'org_a', askFathomEnabled: true }) },
} as unknown as ScopedDb;

const stored = (mode: StoredAISettings['mode']): StoredAISettings => ({
  mode,
  providerOrder: [],
  fallbackEnabled: true,
  capsUsd: {},
  models: { anthropic: {}, openai: {}, bedrock: {} },
  updatedAt: new Date('2026-11-01T00:00:00Z'),
  updatedBy: 'operator-1',
});

const setup = (read: () => StoredAISettings | null) =>
  __setRouterDependenciesForTests({
    now: () => new Date('2026-11-02T12:00:00Z'),
    storedSettings: async () => read(),
    spend: async () => 0,
    apiKey: async (provider: string) => `key-${provider}`,
  } as Partial<RouterDependencies>);

const routedEnv = {
  NODE_ENV: 'production',
  AI_PROVIDER: 'auto',
  ANTHROPIC_API_KEY_SECRET_ID: 'a',
  BEDROCK_REGION: 'ap-southeast-1',
};
const legacyEnv = {
  NODE_ENV: 'production',
  AI_PROVIDER: 'groq',
  GROQ_API_KEY: 'test-key',
  AI_MODEL: 'test-model',
  BEDROCK_REGION: 'ap-southeast-1',
};

afterEach(() => {
  __setRouterDependenciesForTests(null);
  vi.restoreAllMocks();
});

describe.each([
  ['routed selector', routedEnv],
  ['legacy selector', legacyEnv],
])('Ask Fathom availability agrees with the call path (%s)', (_name, env) => {
  it('base ready, policy unreadable with no last-known policy: not available', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    setup(() => {
      throw new Error('db down');
    });
    const result = await readAskFathomAvailability(db, 'org_a', env);
    expect(result?.availability).toMatchObject({
      available: false,
      unavailableReason: 'AI_UNAVAILABLE',
    });
  });

  it('base ready, no Force: available', async () => {
    setup(() => stored('Auto'));
    const result = await readAskFathomAvailability(db, 'org_a', env);
    expect(result?.availability).toMatchObject({ available: true, unavailableReason: null });
  });

  it('base ready, forced to a provider that is not configured: not available', async () => {
    setup(() => stored('ForceOpenAI'));
    const result = await readAskFathomAvailability(db, 'org_a', env);
    expect(result?.availability).toMatchObject({
      available: false,
      unavailableReason: 'AI_UNAVAILABLE',
    });
  });

  it('base ready, forced to a configured provider: available', async () => {
    setup(() => stored('ForceBedrock'));
    const result = await readAskFathomAvailability(db, 'org_a', env);
    expect(result?.availability).toMatchObject({ available: true });
  });
});

describe('Ask Fathom availability when the base setup is not ready', () => {
  it('a configured forced provider keeps AI available (routed selector)', async () => {
    setup(() => stored('ForceBedrock'));
    const env = { ...routedEnv, ANTHROPIC_API_KEY_SECRET_ID: '' };
    const result = await readAskFathomAvailability(db, 'org_a', env);
    expect(result?.availability).toMatchObject({ available: true });
  });
});
