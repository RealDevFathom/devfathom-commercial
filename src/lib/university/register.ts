/** Only these identifiers can preselect an action. Input still goes through
 * the same live server action authorization and business rules. */
const keys: Record<string, string> = {
  Application: 'applicationId',
  Enrollment: 'enrollmentId',
  'Student program': 'studentProgramId',
  Campus: 'campusId',
  Program: 'programId',
  Intake: 'intakeId',
  Section: 'sectionId',
  'Curriculum course': 'courseId',
  'Published merit list': 'listId',
  'Admissions appeal': 'appealId',
  'Seat category': 'categoryId',
  Refund: 'requestId',
};

// The bank's transaction reference is unique only within a provider. Encode
// the pair without delimiters that can also occur in imported bank data.
export function receiptKey(provider: string, transactionId: string) {
  return JSON.stringify([provider, transactionId]);
}

export function rowSelection(office: string, row: Record<string, unknown>) {
  const kind = String(office === 'finance' ? row.category : row.record);
  const name = keys[kind];
  const result: Record<string, string> = {};
  if (name && row.id) result[name] = String(row.id);
  if (kind === 'Challan') result.reference = String(row.reference ?? row.record);
  if (kind === 'Bank receipt') {
    const transactionId = row.transaction_id ?? row.record;
    if (typeof row.provider === 'string' && typeof transactionId === 'string')
      result.receiptKey = receiptKey(row.provider, transactionId);
  }
  if (kind === 'Pending signatures') result.reference = String(row.reference);
  if (office === 'imports' && row.digest && row.id) {
    result.batchId = String(row.id);
    result.digest = String(row.digest);
  }
  if (office === 'reporting' && row.id) result.id = String(row.id);
  return result;
}
