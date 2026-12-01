// Throw inside the transaction, then return its report only once rollback succeeds.
export async function rollbackPreview<T>(
  transaction: (finish: (report: T) => never) => Promise<never>
): Promise<T> {
  const rollback = new Error('Rollback Abuzar preview');
  let report: T;
  try {
    return await transaction((value) => {
      report = value;
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
    return report!;
  }
}
