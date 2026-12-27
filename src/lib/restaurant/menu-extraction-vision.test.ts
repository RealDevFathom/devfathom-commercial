import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ generateText: vi.fn(), createAIModel: vi.fn() }));
vi.mock('@/lib/ai/provider', async (original) => ({
  ...(await original<typeof import('@/lib/ai/provider')>()),
  createAIModel: mocks.createAIModel,
}));
vi.mock('ai', async (original) => ({
  ...(await original<typeof import('ai')>()),
  generateText: mocks.generateText,
}));
import { createVisionMenuExtractionAdapter } from './menu-extraction-vision';
const page = { pageNumber: 1, lines: [{ productName: 'Dish' }], warnings: [] };
const request = {
  organizationId: 'org_1',
  content: Buffer.from('fake'),
  mimeType: 'image/png' as const,
  pageCount: 1,
  defaultCurrency: null,
  importId: 'imp_1',
};
beforeEach(() => {
  vi.stubEnv('AI_PROVIDER', 'google');
  vi.stubEnv('AI_MODEL', 'gemini-test');
  vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'synthetic');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
describe('VISION global gate', () => {
  it.each([undefined, '', ' ', 'disabled', 'typo'])(
    'blocks %s before injected selection or SDK calls',
    async (provider) => {
      vi.stubEnv('AI_PROVIDER', provider);
      const selectModel = vi.fn();
      await expect(
        createVisionMenuExtractionAdapter({ selectModel }).extract(request)
      ).rejects.toMatchObject({
        reason: 'ADAPTER_UNAVAILABLE',
        message: 'Menu extraction is unavailable.',
      });
      expect(selectModel).not.toHaveBeenCalled();
      expect(mocks.generateText).not.toHaveBeenCalled();
    }
  );
  it('attributes vision usage to the organization without passing the tenant ID to the model', async () => {
    mocks.createAIModel.mockReturnValueOnce({
      model: 'fake-model',
      provider: 'google',
      modelId: 'fake-model',
    });
    mocks.generateText.mockResolvedValueOnce({ output: { pages: [page] }, finishReason: 'stop' });
    await createVisionMenuExtractionAdapter().extract(request);
    expect(mocks.createAIModel).toHaveBeenCalledWith(expect.anything(), {
      feature: 'restaurant-menu-vision',
      organizationId: request.organizationId,
    });
    expect(JSON.stringify(mocks.generateText.mock.calls[0][0].messages)).not.toContain(
      request.organizationId
    );
  });
  it('uses an enabled injected model and normalizes a mocked SDK response', async () => {
    vi.stubEnv('AI_PROVIDER', 'google');
    const selectModel = vi.fn(() => ({
      model: 'fake-model',
      provider: 'google' as const,
      modelId: 'fake-model',
    }));
    mocks.generateText.mockResolvedValueOnce({ output: { pages: [page] }, finishReason: 'stop' });
    await expect(
      createVisionMenuExtractionAdapter({ selectModel }).extract(request)
    ).resolves.toMatchObject({ adapter: 'VISION', pages: [{ lines: [{ productName: 'Dish' }] }] });
    expect(selectModel).toHaveBeenCalledOnce();
    expect(mocks.generateText).toHaveBeenCalledOnce();
  });
  it.each([
    { pages: [], pageCount: 1, finishReason: 'stop' },
    { pages: [page], pageCount: 2, finishReason: 'stop' },
    { pages: [page, page], pageCount: 2, finishReason: 'stop' },
    { pages: [{ ...page, pageNumber: 0 }], pageCount: 1, finishReason: 'stop' },
    { pages: [{ ...page, lines: [] }], pageCount: 1, finishReason: 'stop' },
    { pages: [{ ...page, lines: Array(401).fill({}) }], pageCount: 1, finishReason: 'stop' },
    { pages: [page], pageCount: 1, finishReason: 'length' },
  ])(
    'rejects an incomplete transcription before review, case %#',
    async ({ pages, pageCount, finishReason }) => {
      const selectModel = () => ({
        model: 'fake-model',
        provider: 'google' as const,
        modelId: 'fake-model',
      });
      mocks.generateText.mockResolvedValueOnce({ output: { pages }, finishReason });
      await expect(
        createVisionMenuExtractionAdapter({ selectModel }).extract({ ...request, pageCount })
      ).rejects.toMatchObject({ reason: 'MALFORMED_OUTPUT' });
    }
  );
  it('never reads structured output when the provider stopped early', async () => {
    const output = vi.fn(() => ({ pages: [page] }));
    mocks.generateText.mockResolvedValueOnce({
      finishReason: 'length',
      get output() {
        return output();
      },
    });
    const selectModel = () => ({
      model: 'fake-model',
      provider: 'google' as const,
      modelId: 'fake-model',
    });
    await expect(
      createVisionMenuExtractionAdapter({ selectModel }).extract(request)
    ).rejects.toMatchObject({ reason: 'MALFORMED_OUTPUT' });
    expect(output).not.toHaveBeenCalled();
  });
  it('sanitizes enabled-provider selection failures', async () => {
    vi.stubEnv('AI_PROVIDER', 'google');
    const selectModel = vi.fn(() => {
      throw new Error('fake-sensitive-configuration');
    });
    await expect(
      createVisionMenuExtractionAdapter({ selectModel }).extract(request)
    ).rejects.toMatchObject({
      reason: 'ADAPTER_UNAVAILABLE',
      message: 'Menu extraction is unavailable.',
    });
    expect(selectModel).toHaveBeenCalledOnce();
    expect(mocks.generateText).not.toHaveBeenCalled();
  });
});
