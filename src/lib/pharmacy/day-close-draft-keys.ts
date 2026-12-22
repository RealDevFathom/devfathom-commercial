// Shared by the day-close form and sign-out without loading the form's validation code.
const PREFIX = 'devfathom.pharmacy.day-close.v1:';

export function dayCloseDraftKey(
  organizationId: string,
  accountId: string,
  branchId: string,
  date: string
) {
  return `${PREFIX}${JSON.stringify([organizationId, accountId, branchId, date])}`;
}

/** Forget every count and variance note in this tab when leaving a shared till. */
export function clearAllDayCloseDrafts(): void {
  try {
    const storage = window.sessionStorage;
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (key?.startsWith(PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Blocked browser storage must never prevent sign-out.
  }
}
