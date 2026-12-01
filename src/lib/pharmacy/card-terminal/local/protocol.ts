// Phase 1 simulator wire format. All frames are ASCII, terminated by LF.
// The simulator introduces itself on open. An unidentified port receives no bytes.
export const READY = 'DF-FAKE/1 READY\n';

export function validTest(ref: string, amount: number) {
  return (
    /^test-[a-p]{32}$/.test(ref) &&
    Number.isSafeInteger(amount) &&
    amount > 0 &&
    amount <= 99_999_999
  );
}

export function newTestReference() {
  // Alphabetic encoding keeps even coincidental card-number sequences off the wire.
  const random = crypto.getRandomValues(new Uint8Array(16));
  return (
    'test-' +
    Array.from(random, (byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join('')
  );
}

export function testFrame(ref: string, amount: number) {
  return `DF-FAKE/1 TEST ${ref} PKR ${amount}\n`;
}

export function receiptFrame(ref: string, amount: number) {
  return `DF-FAKE/1 RECEIVED ${ref} PKR ${amount}\n`;
}
