import { NoObjectGeneratedError } from 'ai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AIModelSelection } from '@/lib/ai/provider';

import {
  FIXTURE_RX_OCR_VERSION,
  RxOcrError,
  VISION_RX_OCR_VERSION,
  configuredRxOcrAdapterName,
  createFixtureRxOcrAdapter,
  createVisionRxOcrAdapter,
  normalizeRxOcrExtraction,
  proposeRxPrefill,
  resolveRxOcrAdapter,
  type RxOcrExtraction,
  type RxOcrRequest,
} from './rx-ocr';

const mocks = vi.hoisted(() => ({
  generateObject: vi.fn(),
  createAIModel: vi.fn(),
}));

vi.mock('@/lib/ai/provider', () => ({ createAIModel: mocks.createAIModel }));
vi.mock('ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ai')>()),
  generateObject: mocks.generateObject,
}));

beforeEach(() => {
  vi.resetAllMocks();
});

const unread = Object.freeze({ value: null, confidence: 0 });
const drugName = Object.freeze({ value: 'Synthamycin', confidence: 0.9 });
const emptyExtraction = Object.freeze({
  adapter: 'VISION',
  adapterVersion: 'synthetic-v1',
  lines: Object.freeze([]),
} satisfies RxOcrExtraction);

function request(content = Buffer.from([0x89, 0x50, 0x4e, 0x47]), signal?: AbortSignal) {
  return Object.freeze({
    content,
    mimeType: 'image/png',
    sourceFileRef: 'synthetic-rx-u15.png',
    signal,
  } satisfies RxOcrRequest);
}

describe('normalizeRxOcrExtraction', () => {
  it.each([
    { label: 'no lines', lines: [] },
    { label: 'null and undefined lines', lines: [null, undefined] },
    { label: 'strength without a name or dose', lines: [{ strength: { value: '250 mg' } }] },
    {
      label: 'empty name and dose text',
      lines: [{ drugName: { value: '' }, dose: { value: '' } }],
    },
  ])('returns an empty extraction for $label', ({ lines }) => {
    const frozenLines = Object.freeze(lines.map((line) => line && Object.freeze(line)));
    expect(normalizeRxOcrExtraction('VISION', 'synthetic-v1', frozenLines)).toEqual(
      emptyExtraction
    );
  });

  const amountsInPaisa = [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER];
  it.each([
    { label: 'empty text', strength: { value: '', confidence: 1 }, expected: unread },
    { label: 'unreadable (null) text', strength: { value: null, confidence: 1 }, expected: unread },
    { label: 'a null field', strength: null, expected: unread },
    { label: 'an undefined field', strength: undefined, expected: unread },
    {
      label: 'very long text',
      strength: { value: 'x'.repeat(12_000), confidence: 0.75 },
      expected: { value: 'x'.repeat(200), confidence: 0.75 },
    },
    {
      label: 'Urdu numerals',
      strength: { value: '  ۲۵۰   mg  ', confidence: 0.9 },
      expected: { value: '۲۵۰ mg', confidence: 0.9 },
    },
    ...amountsInPaisa.flatMap((amount) => [
      {
        label: `literal ${amount} paisa text`,
        strength: { value: `${amount} paisa`, confidence: 0.8 },
        expected: { value: `${amount} paisa`, confidence: 0.8 },
      },
      {
        label: `non-text ${amount} paisa amount`,
        strength: { value: amount, confidence: 1 },
        expected: unread,
      },
    ]),
  ])('normalizes $label without mutating the source', ({ strength, expected }) => {
    const line = Object.freeze({
      drugName,
      strength: strength && Object.freeze({ ...strength }),
      dose: null,
    });
    const lines = Object.freeze([line]);
    const result = normalizeRxOcrExtraction('VISION', 'synthetic-v1', lines);

    expect(result.lines).toEqual([{ drugName, strength: expected, dose: unread }]);
    expect(lines).toStrictEqual([{ drugName, strength, dose: null }]);
  });

  it.each([10, 12])('retains at most ten readable lines in order out of %i', (count) => {
    const readable = Array.from({ length: count }, (_, index) =>
      Object.freeze({ dose: Object.freeze({ value: `Dose ${index + 1}`, confidence: 0.8 }) })
    );
    const lines = Object.freeze([undefined, ...readable]);

    const result = normalizeRxOcrExtraction('VISION', 'synthetic-v1', lines);

    expect(result.lines.map(({ dose }) => dose.value)).toEqual(
      Array.from({ length: 10 }, (_, index) => `Dose ${index + 1}`)
    );
    expect(lines).toEqual([undefined, ...readable]);
  });

  const boundaryPrefix = 'x'.repeat(199);
  const fittingEmoji = `${'x'.repeat(198)}💊`;
  it.each([
    { label: 'a complete emoji', value: fittingEmoji, expected: fittingEmoji },
    {
      label: 'the emoji and first trailing character before discarded text',
      value: `${fittingEmoji}tail`,
      expected: `${fittingEmoji}t`,
    },
  ])('keeps $label intact', ({ value, expected }) => {
    const raw = [{ drugName, strength: { value, confidence: 0.8 } }];
    expect(normalizeRxOcrExtraction('VISION', 'synthetic-v1', raw).lines[0]?.strength).toEqual({
      value: expected,
      confidence: 0.8,
    });
  });

  it('keeps a complete emoji as the 200th code point', () => {
    const raw = [{ drugName, strength: { value: `${boundaryPrefix}💊`, confidence: 0.8 } }];
    expect(normalizeRxOcrExtraction('VISION', 'synthetic-v1', raw).lines[0]?.strength).toEqual({
      value: `${boundaryPrefix}💊`,
      confidence: 0.8,
    });
  });

  // An incoming lone surrogate survives normalization as a confident strength.
  it.fails('discards a strength made only of half an emoji', () => {
    const raw = [{ drugName, strength: { value: '💊'.slice(0, 1), confidence: 0.8 } }];
    expect(normalizeRxOcrExtraction('VISION', 'synthetic-v1', raw).lines[0]?.strength).toEqual(
      unread
    );
  });
});

describe('RxOcrError', () => {
  it.each(['ADAPTER_UNAVAILABLE', 'PROVIDER_FAILED', 'MALFORMED_OUTPUT'] as const)(
    'preserves the message and %s reason',
    (reason) => {
      const error = new RxOcrError('Synthetic OCR failure', reason);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ name: 'RxOcrError', message: 'Synthetic OCR failure', reason });
    }
  );
});

describe('createFixtureRxOcrAdapter', () => {
  it.each(['image/png', 'image/webp'] as const)(
    'preserves the %s request and returns the fixed field confidences offline',
    async (mimeType) => {
      const input = Object.freeze({ ...request(), mimeType });
      const original = Buffer.from(input.content);
      const adapter = createFixtureRxOcrAdapter();

      expect(adapter).toMatchObject({ name: 'FIXTURE', version: FIXTURE_RX_OCR_VERSION });
      const result = await adapter.extract(input);
      expect(
        result.lines.map(({ drugName, strength, dose }) => ({
          nameConfidence: drugName.confidence,
          strength,
          doseConfidence: dose.confidence,
        }))
      ).toEqual([
        {
          nameConfidence: 0.91,
          strength: { value: '250 mg', confidence: 0.88 },
          doseConfidence: 0.64,
        },
      ]);
      expect(input).toStrictEqual({ ...request(original), mimeType });
      expect(mocks.createAIModel).not.toHaveBeenCalled();
      expect(mocks.generateObject).not.toHaveBeenCalled();
    }
  );

  it('rejects an empty image without contacting a provider', async () => {
    const input = request(Buffer.alloc(0));
    await expect(createFixtureRxOcrAdapter().extract(input)).rejects.toMatchObject({
      name: 'RxOcrError',
      reason: 'MALFORMED_OUTPUT',
    });
    expect(input.content).toHaveLength(0);
    expect(mocks.createAIModel).not.toHaveBeenCalled();
    expect(mocks.generateObject).not.toHaveBeenCalled();
  });
});

describe('createVisionRxOcrAdapter', () => {
  const selection = Object.freeze({
    model: 'synthetic-model',
    provider: 'google',
    modelId: 'synthetic-model',
  } satisfies AIModelSelection);

  it.each([false, true])(
    'sends a separate image part and preserves inputs (caller signal present: %s)',
    async (withSignal) => {
      const controller = new AbortController();
      const input = request(undefined, withSignal ? controller.signal : undefined);
      const original = Buffer.from(input.content);
      const options = Object.freeze({ selectModel: () => selection, timeoutMs: 5_000 });
      const lines = Object.freeze([
        Object.freeze({ drugName: Object.freeze({ value: '  Synthamycin  ', confidence: 0.9 }) }),
      ]);
      mocks.generateObject.mockResolvedValueOnce({ object: Object.freeze({ lines }) });
      const adapter = createVisionRxOcrAdapter(options);

      expect(adapter).toMatchObject({ name: 'VISION', version: VISION_RX_OCR_VERSION });
      await expect(adapter.extract(input)).resolves.toEqual({
        adapter: 'VISION',
        adapterVersion: VISION_RX_OCR_VERSION,
        lines: [{ drugName, strength: unread, dose: unread }],
      });
      expect(mocks.generateObject).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          model: selection.model,
          temperature: 0,
          maxRetries: 0,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: expect.any(String) },
                { type: 'image', image: original, mediaType: input.mimeType },
              ],
            },
          ],
        })
      );
      const call = mocks.generateObject.mock.calls[0]![0];
      expect(call.messages[0].content[0].text).not.toContain(input.sourceFileRef);
      expect(call.abortSignal.aborted).toBe(false);
      expect(input).toStrictEqual(request(original, input.signal));
      expect(lines[0]?.drugName.value).toBe('  Synthamycin  ');
      expect(mocks.createAIModel).not.toHaveBeenCalled();
      controller.abort();
      expect(call.abortSignal.aborted).toBe(withSignal);
    }
  );

  it.each([
    { error: new Error('Synthetic upstream failure'), reason: 'PROVIDER_FAILED' },
    {
      error: new NoObjectGeneratedError({
        message: 'No structured reading',
        response: { id: 'synthetic-response', timestamp: new Date(0), modelId: selection.modelId },
        usage: {
          inputTokens: 0,
          inputTokenDetails: { noCacheTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          outputTokens: 0,
          outputTokenDetails: { textTokens: 0, reasoningTokens: 0 },
          totalTokens: 0,
        },
        finishReason: 'stop',
      }),
      reason: 'MALFORMED_OUTPUT',
    },
  ])('maps a mocked provider error to $reason', async ({ error, reason }) => {
    mocks.generateObject.mockRejectedValueOnce(error);
    const input = request();
    const original = Buffer.from(input.content);
    const result = createVisionRxOcrAdapter({ selectModel: () => selection }).extract(input);

    await expect(result).rejects.toBeInstanceOf(RxOcrError);
    await expect(result).rejects.toHaveProperty('reason', reason);
    expect(input).toStrictEqual(request(original));
  });

  it('selects the default prescription feature for an empty structured reading', async () => {
    mocks.createAIModel.mockReturnValueOnce(selection);
    mocks.generateObject.mockResolvedValueOnce({ object: { lines: [] } });

    await expect(createVisionRxOcrAdapter().extract(request())).resolves.toEqual({
      adapter: 'VISION',
      adapterVersion: VISION_RX_OCR_VERSION,
      lines: [],
    });
    expect(mocks.createAIModel).toHaveBeenCalledExactlyOnceWith(process.env, {
      feature: 'pharmacy-rx-ocr',
    });
  });
});

describe('configuredRxOcrAdapterName', () => {
  it.each([
    { label: 'empty environment', env: {}, expected: null },
    { label: 'undefined setting', env: { PHARMACY_RX_OCR_ADAPTER: undefined }, expected: null },
    { label: 'empty setting', env: { PHARMACY_RX_OCR_ADAPTER: '' }, expected: null },
    { label: 'unknown setting', env: { PHARMACY_RX_OCR_ADAPTER: 'auto' }, expected: null },
    {
      label: 'fixture setting',
      env: { PHARMACY_RX_OCR_ADAPTER: '  fixture ' },
      expected: 'FIXTURE',
    },
    { label: 'vision setting', env: { PHARMACY_RX_OCR_ADAPTER: ' ViSiOn\n' }, expected: 'VISION' },
  ])('reads the $label without rewriting it', ({ env, expected }) => {
    const input = Object.freeze({ ...env });
    expect(configuredRxOcrAdapterName(input)).toBe(expected);
    expect(input).toStrictEqual(env);
  });
});

describe('resolveRxOcrAdapter', () => {
  it.each([
    ['FIXTURE', FIXTURE_RX_OCR_VERSION],
    ['VISION', VISION_RX_OCR_VERSION],
  ] as const)('resolves %s without starting extraction', (name, version) => {
    expect(resolveRxOcrAdapter(name)).toEqual({ name, version, extract: expect.any(Function) });
    expect(mocks.createAIModel).not.toHaveBeenCalled();
    expect(mocks.generateObject).not.toHaveBeenCalled();
  });
});

describe('proposeRxPrefill', () => {
  const catalogue = Object.freeze([
    Object.freeze({ id: 'unrelated', productName: 'Other synthetic product', brandName: null }),
    ...Array.from({ length: 6 }, (_, index) =>
      Object.freeze({
        id: `medicine-${index + 1}`,
        productName: `Synthetic product ${index + 1}`,
        brandName: 'Synthamycin Plus',
      })
    ),
  ]);

  it.each([
    { label: 'empty extraction', extraction: emptyExtraction, medicines: catalogue, expected: [] },
    ...[
      {
        label: 'empty catalogue',
        value: drugName.value,
        medicines: Object.freeze([]),
        expected: [],
      },
      { label: 'no read name', value: null, medicines: catalogue, expected: [] },
      { label: 'short read name', value: 'Sy', medicines: catalogue, expected: [] },
      {
        label: 'case-insensitive brand matches capped in catalogue order',
        value: 'SYNTHAMYCIN ۲۵۰',
        medicines: catalogue,
        expected: Array.from({ length: 5 }, (_, index) => ({
          medicineId: `medicine-${index + 1}`,
          label: `Synthetic product ${index + 1}`,
        })),
      },
    ].map(({ label, value, medicines, expected }) => ({
      label,
      extraction: Object.freeze({
        ...emptyExtraction,
        lines: Object.freeze([
          Object.freeze({
            drugName: Object.freeze({ value, confidence: value === null ? 0 : 0.9 }),
            strength: unread,
            dose: unread,
          }),
        ]),
      }),
      medicines,
      expected: [expected],
    })),
  ])(
    'keeps $label as an unconfirmed proposal without changing inputs',
    ({ extraction, medicines, expected }) => {
      const originalExtraction = structuredClone(extraction);
      const originalMedicines = structuredClone(medicines);
      const result = proposeRxPrefill(extraction, medicines);

      expect(result).toEqual({
        ...extraction,
        status: 'PROPOSED',
        requiresPharmacistConfirmation: true,
        lines: extraction.lines.map((line, index) => ({
          ...line,
          medicineCandidates: expected[index],
        })),
      });
      expect(extraction).toStrictEqual(originalExtraction);
      expect(medicines).toStrictEqual(originalMedicines);
    }
  );
});
