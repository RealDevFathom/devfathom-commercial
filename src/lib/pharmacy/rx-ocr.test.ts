import { NoObjectGeneratedError } from 'ai';
import { describe, expect, it, vi } from 'vitest';

import type { AIModelSelection } from '@/lib/ai/provider';
import {
  configuredRxOcrAdapterName,
  createVisionRxOcrAdapter,
  FIXTURE_RX_OCR_VERSION,
  normalizeRxOcrExtraction,
  proposeRxPrefill,
  resolveRxOcrAdapter,
  RxOcrError,
  VISION_RX_OCR_VERSION,
  type RxOcrRequest,
} from './rx-ocr';

const { generateObject, createAIModel } = vi.hoisted(() => ({
  generateObject: vi.fn(),
  createAIModel: vi.fn(),
}));

vi.mock('ai', async (original) => ({ ...(await original<typeof import('ai')>()), generateObject }));
vi.mock('@/lib/ai/provider', () => ({ createAIModel }));

const request: RxOcrRequest = {
  content: Buffer.from('synthetic-image'),
  mimeType: 'image/png',
  sourceFileRef: 'synthetic-file',
};
const normalize = (lines: Parameters<typeof normalizeRxOcrExtraction>[2]) =>
  normalizeRxOcrExtraction('FIXTURE', 'test-version', lines);
const emptyField = { value: null, confidence: 0 };

describe('Rx OCR configuration and fixture', () => {
  it.each([
    [undefined, null],
    ['', null],
    ['  ', null],
    ['other', null],
    [' fixture ', 'FIXTURE'],
    [' Vision ', 'VISION'],
  ])('resolves explicit adapter setting %j to %j', (input, expected) => {
    expect(configuredRxOcrAdapterName({ PHARMACY_RX_OCR_ADAPTER: input })).toBe(expected);
  });

  it('produces deterministic fixture fields and refuses an empty fixture image', async () => {
    const adapter = resolveRxOcrAdapter('FIXTURE');
    const result = await adapter.extract(request);
    expect(result).toEqual({
      adapter: 'FIXTURE',
      adapterVersion: FIXTURE_RX_OCR_VERSION,
      lines: [
        {
          drugName: { value: 'Fathomcillin', confidence: 0.91 },
          strength: { value: '250 mg', confidence: 0.88 },
          dose: { value: '1 capsule every 8 hours for 5 days', confidence: 0.64 },
        },
      ],
    });
    await expect(adapter.extract({ ...request, content: Buffer.alloc(0) })).rejects.toMatchObject({
      name: 'RxOcrError',
      reason: 'MALFORMED_OUTPUT',
    });
    expect(resolveRxOcrAdapter('VISION')).toMatchObject({
      name: 'VISION',
      version: VISION_RX_OCR_VERSION,
    });
  });
});

describe('normalizing Rx OCR', () => {
  it.each([null, undefined, {}, ''])('refuses a non-array line list (%j)', (input) => {
    expect(() => normalize(input as never)).toThrow(RxOcrError);
    expect(() => normalize(input as never)).toThrow(
      expect.objectContaining({ reason: 'MALFORMED_OUTPUT' })
    );
  });

  it('drops empty and strength-only lines but retains name-only and dose-only lines', () => {
    expect(normalize([]).lines).toEqual([]);
    expect(
      normalize([
        null,
        undefined,
        {},
        { strength: { value: '9 units' } },
        { drugName: { value: '  ', confidence: 1 }, dose: { value: 0, confidence: 1 } },
        { drugName: { value: '  Test   Tablet  ', confidence: 0.126 } },
        { dose: { value: 'once', confidence: 0.124 } },
      ]).lines
    ).toEqual([
      {
        drugName: { value: 'Test Tablet', confidence: 0.13 },
        strength: emptyField,
        dose: emptyField,
      },
      { drugName: emptyField, strength: emptyField, dose: { value: 'once', confidence: 0.12 } },
    ]);
  });

  it.each([
    [0, 0],
    [-0.1, 0],
    [1, 1],
    [1.1, 1],
    [NaN, 0],
    [Infinity, 0],
    ['0.9', 0],
    [null, 0],
  ])('normalizes confidence %s to %s without dropping a stated field', (confidence, expected) => {
    expect(normalize([{ drugName: { value: 'Tablet', confidence } }]).lines[0].drugName).toEqual({
      value: 'Tablet',
      confidence: expected,
    });
  });

  it('withholds overlong directions and takes ten usable lines in input order', () => {
    const result = normalize([
      {},
      ...Array.from({ length: 11 }, (_, i) => ({
        drugName: { value: `Line ${i}` },
        strength: { value: 'a'.repeat(200) },
        dose: { value: 'b'.repeat(201), confidence: 0.98 },
      })),
    ]);
    expect(result.lines.map((line) => line.drugName.value)).toEqual(
      Array.from({ length: 10 }, (_, i) => `Line ${i}`)
    );
    expect(result.lines[0].strength.value).toBe('a'.repeat(200));
    expect(result.lines[0].dose).toEqual({ value: null, confidence: 0, truncated: true });
    const dose = { value: 'b'.repeat(199) + '💊', confidence: 0.98 };
    expect(normalize([{ dose }]).lines[0].dose).toEqual(dose);
  });

  it('keeps a whole Unicode code point at the text cap and drops the next one', () => {
    const atCap = 'a'.repeat(199) + '𐐀';
    expect(normalize([{ drugName: { value: atCap + 'b' } }]).lines[0].drugName.value).toBe(atCap);
  });
});

describe('vision OCR with a local provider double', () => {
  const selection = { model: {} } as AIModelSelection;
  const adapter = () => createVisionRxOcrAdapter({ selectModel: () => selection });

  it('selects the model with the request organisation for the usage ledger', async () => {
    const selectModel = vi.fn(() => selection);
    generateObject.mockReset().mockResolvedValueOnce({ object: { lines: [] } });
    await createVisionRxOcrAdapter({ selectModel }).extract({
      ...request,
      organizationId: 'org-a',
    });
    expect(selectModel).toHaveBeenCalledWith({ organizationId: 'org-a' });
  });

  it('sends the image separately and returns normalized transcription', async () => {
    generateObject.mockReset().mockResolvedValueOnce({
      object: { lines: [{ drugName: { value: ' Tablet ', confidence: 2 } }] },
    });
    await expect(adapter().extract(request)).resolves.toEqual({
      adapter: 'VISION',
      adapterVersion: VISION_RX_OCR_VERSION,
      lines: [
        { drugName: { value: 'Tablet', confidence: 1 }, strength: emptyField, dose: emptyField },
      ],
    });
    expect(generateObject).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        model: selection.model,
        temperature: 0,
        maxRetries: 0,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: expect.not.stringContaining(request.sourceFileRef) },
              { type: 'image', image: request.content, mediaType: 'image/png' },
            ],
          },
        ],
      })
    );
  });

  it('passes the organisation and branch to the model selection', async () => {
    generateObject.mockReset().mockRejectedValueOnce(new Error('stop after selection'));
    createAIModel.mockReset().mockReturnValueOnce({ model: {}, provider: 'auto', modelId: 'auto' });
    await resolveRxOcrAdapter('VISION')
      .extract({ ...request, organizationId: 'org-a', branchId: 'branch-1' })
      .catch(() => undefined);
    expect(createAIModel).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        feature: 'pharmacy-rx-ocr',
        organizationId: 'org-a',
        branchId: 'branch-1',
      })
    );
  });

  it('does not invoke OCR when adapter selection fails', async () => {
    generateObject.mockReset();
    createAIModel.mockReset().mockImplementationOnce(() => {
      throw new Error('unconfigured');
    });
    await expect(resolveRxOcrAdapter('VISION').extract(request)).rejects.toMatchObject({
      reason: 'ADAPTER_UNAVAILABLE',
    });
    expect(generateObject).not.toHaveBeenCalled();
  });

  it.each([
    [
      new NoObjectGeneratedError({
        message: 'fixture structure error',
        response: { id: 'synthetic-response', timestamp: new Date(0), modelId: 'synthetic' },
        finishReason: 'stop',
        usage: {
          inputTokens: 0,
          inputTokenDetails: { noCacheTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          outputTokens: 0,
          outputTokenDetails: { textTokens: 0, reasoningTokens: 0 },
          totalTokens: 0,
        },
      }),
      'MALFORMED_OUTPUT',
    ],
    [new Error('fixture provider error'), 'PROVIDER_FAILED'],
    ['fixture rejection', 'PROVIDER_FAILED'],
  ])('classifies provider rejection as %s with reason %s', async (error, reason) => {
    generateObject.mockReset().mockRejectedValueOnce(error);
    await expect(adapter().extract(request)).rejects.toMatchObject({ name: 'RxOcrError', reason });
  });

  it.each(['caller', 'timeout'])('forwards cancellation from the %s', async (mode) => {
    const caller = new AbortController();
    const vision = createVisionRxOcrAdapter({
      selectModel: () => selection,
      timeoutMs: mode === 'timeout' ? 0 : 60_000,
    });
    generateObject.mockReset().mockImplementationOnce(
      ({ abortSignal }: { abortSignal: AbortSignal }) =>
        new Promise((_, reject) => {
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true });
        })
    );
    const pending = vision.extract({
      ...request,
      ...(mode === 'caller' && { signal: caller.signal }),
    });
    if (mode === 'caller') caller.abort();
    await expect(pending).rejects.toMatchObject({ reason: 'PROVIDER_FAILED' });
    const signal = generateObject.mock.calls[0][0].abortSignal;
    expect(signal.aborted).toBe(true);
    expect(signal.reason.name).toBe(mode === 'caller' ? 'AbortError' : 'TimeoutError');
  });
});

describe('prefill proposal', () => {
  it('keeps an exact Urdu name ahead of partial matches without selecting it', () => {
    const name = 'سنتھیٹک';
    const medicines = [
      ...Array.from({ length: 6 }, (_, i) => ({
        id: String(i),
        productName: name + i,
        brandName: null,
      })),
      { id: 'exact', productName: name, brandName: null },
    ];
    const proposal = proposeRxPrefill(normalize([{ drugName: { value: name } }]), medicines);
    expect(proposal.requiresPharmacistConfirmation).toBe(true);
    expect(proposal.lines[0].medicineCandidates[0]).toEqual({ medicineId: 'exact', label: name });
  });

  it('caps ordered product and brand candidates without selecting one', () => {
    const extraction = normalize([{ drugName: { value: 'ＴＡＢlet 100', confidence: 0.8 } }]);
    const medicines = [
      { id: 'other', productName: 'Other', brandName: null },
      { id: 'product', productName: 'Generic Tablet', brandName: null },
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `brand-${i}`,
        productName: `Product ${i}`,
        brandName: 'Tablets',
      })),
    ];
    expect(proposeRxPrefill(extraction, medicines)).toEqual({
      status: 'PROPOSED',
      requiresPharmacistConfirmation: true,
      adapter: 'FIXTURE',
      adapterVersion: 'test-version',
      lines: [
        {
          ...extraction.lines[0],
          medicineCandidates: [
            { medicineId: 'product', label: 'Generic Tablet' },
            ...medicines
              .slice(2, 6)
              .map(({ id, productName }) => ({ medicineId: id, label: productName })),
          ],
        },
      ],
    });
  });

  it.each([null, 'ab', '!!!'])('does not offer candidates for unusable name %j', (value) => {
    const extraction = normalize([{ drugName: { value }, dose: { value: 'once' } }]);
    expect(
      proposeRxPrefill(extraction, [{ id: 'a', productName: 'Abacus', brandName: null }]).lines[0]
        .medicineCandidates
    ).toEqual([]);
    expect(proposeRxPrefill(extraction, []).lines[0].medicineCandidates).toEqual([]);
    expect(proposeRxPrefill(normalize([]), []).lines).toEqual([]);
  });
});
