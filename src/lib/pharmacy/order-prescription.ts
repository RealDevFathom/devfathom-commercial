export const MAX_PRESCRIPTION_REASON_LENGTH = 160;

/** Require actual text, including Urdu. Whitespace or punctuation alone is not a reason. */
export function validPrescriptionReason(reason: string | undefined): reason is string {
  return (
    typeof reason === 'string' &&
    reason.trim().length <= MAX_PRESCRIPTION_REASON_LENGTH &&
    /[\p{L}\p{N}]/u.test(reason)
  );
}
