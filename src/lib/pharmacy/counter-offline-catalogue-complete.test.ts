import { describe, expect, it } from 'vitest';

import { offlineCatalogueComplete } from './counter-offline-sale';
import type { CounterRuntimeState } from './counter-offline-runtime';

const stateWith = (payload: unknown, verified = true) =>
  ({
    catalog: { snapshots: [{ envelope: { kind: 'RULES' }, verified, payload }] },
  }) as unknown as CounterRuntimeState;

describe('offlineCatalogueComplete', () => {
  it('is false only when the verified RULES say the list was cut short', () => {
    expect(offlineCatalogueComplete(stateWith({ catalogComplete: false }))).toBe(false);
    expect(offlineCatalogueComplete(stateWith({ catalogComplete: true }))).toBe(true);
    // A price list signed before the field existed is not reported as cut short.
    expect(offlineCatalogueComplete(stateWith({}))).toBe(true);
    // An unverified list is never trusted to say anything.
    expect(offlineCatalogueComplete(stateWith({ catalogComplete: false }, false))).toBe(true);
  });
});
