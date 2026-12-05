import { describe, expect, it } from 'vitest';

import {
  RX_ON_DUTY_DECLARATION,
  RX_SOLO_SHIFT_DISCLAIMER,
  rxSoloShiftDisclaimerRecord,
} from './rx-solo-shift';

// Version 1 is evidence of what was accepted. Keep this independent of the live
// constants so changing the words without reviewing the version fails a test.
const versionOneStatement =
  'With this on, the pharmacist who rang up a prescription line at this branch may sign its pharmacist check alone, with their own PIN, by declaring that they are the only pharmacist on duty now, even when other pharmacists are on the staff list. DevFathom cannot see who is on shift, so it records each such sign-off with the declaration and the other pharmacists on the staff list at that moment, and shows them to you. Controlled medicines still need an independent pharmacist. Making sure the declaration is true is your responsibility as the owner.';
const versionOneAcknowledgement =
  'I have read this. This branch runs one pharmacist per shift, and checking the declared sign-offs is my responsibility as the owner.';

describe('solo-shift acceptance and audit wording', () => {
  it('publishes the exact versioned owner statement and acknowledgement', () => {
    expect(RX_SOLO_SHIFT_DISCLAIMER).toEqual({
      version: 'rx-solo-shift-on@1',
      title: 'Turn on “One pharmacist per shift” at this branch?',
      text: versionOneStatement,
      acknowledgement: versionOneAcknowledgement,
    });
  });

  it('records the version, full statement and acknowledgement, but not the dialog title', () => {
    expect(rxSoloShiftDisclaimerRecord()).toBe(
      `rx-solo-shift-on@1: ${versionOneStatement} ${versionOneAcknowledgement}`
    );
  });

  it('publishes the exact declaration shown to the pharmacist and copied to the audit trail', () => {
    expect(RX_ON_DUTY_DECLARATION).toEqual({
      version: 'rx-only-pharmacist-on-duty@1',
      text: 'I am the only pharmacist on duty now.',
    });
  });

  it('keeps both exported wording objects immutable at runtime', () => {
    expect(Object.isFrozen(RX_SOLO_SHIFT_DISCLAIMER)).toBe(true);
    expect(Object.isFrozen(RX_ON_DUTY_DECLARATION)).toBe(true);
  });
});
