import { describe, expect, it } from 'vitest';
import {
  PHARMACIST_CHECK_DISCLAIMER,
  PHARMACIST_CHECK_OFF_NOTE,
  PHARMACIST_CHECK_OFF_SIGNATURE_PREFIX,
  pharmacistCheckDisclaimerRecord,
  pharmacistCheckOffSignature,
} from './pharmacist-check';

const firstDisclaimer = {
  version: 'pharmacist-check-off@1',
  title: 'Turn off the pharmacist check and prescription record at each sale?',
  text: 'With this turned off, the app will no longer ask a pharmacist to check prescription-only and controlled medicines at the sale, and will no longer ask for a prescription to be recorded. Keeping to the drug laws, including pharmacist supervision and prescription records, is then entirely your responsibility as the owner. DevFathom does not check it for you.',
  acknowledgement:
    'I have read this. Keeping to the drug laws at the sale is my responsibility as the owner.',
};

describe('pharmacist check shared records', () => {
  it('keeps the version-one wording and acknowledgement immutable', () => {
    expect(PHARMACIST_CHECK_DISCLAIMER).toEqual(firstDisclaimer);
    expect(Object.isFrozen(PHARMACIST_CHECK_DISCLAIMER)).toBe(true);
  });

  it('records the disclaimer version, body and exact acknowledgement in the audit string', () => {
    expect(pharmacistCheckDisclaimerRecord()).toBe(
      `${firstDisclaimer.version}: ${firstDisclaimer.text} ${firstDisclaimer.acknowledgement}`
    );
  });

  it('names the owner switch explicitly in the counter note', () => {
    expect(PHARMACIST_CHECK_OFF_NOTE).toBe('Pharmacist check is switched off by the owner');
  });

  it('shares the stable prefix used to recognise controlled-register entries', () => {
    expect(PHARMACIST_CHECK_OFF_SIGNATURE_PREFIX).toBe('pharmacist-check-off:');
  });

  // The policy reader, not this formatter, rejects absent or invalid policy versions.
  it.each([
    [1, '1'],
    [17, '17'],
    [0, '0'],
    [-1, '-1'],
    [1.25, '1.25'],
    [2_147_483_647, '2147483647'],
    [Number.MAX_SAFE_INTEGER, '9007199254740991'],
  ])('formats version %s without rounding or coercion to a default', (version, digits) => {
    expect(pharmacistCheckOffSignature(version)).toBe(`pharmacist-check-off:v${digits}`);
  });
});
