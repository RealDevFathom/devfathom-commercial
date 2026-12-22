// Each picker is resolved from the operation's declared field on the server.
const shared: Record<string, string> = {
  campusId: 'campus',
  programId: 'program',
  unitId: 'unit',
  facultyId: 'faculty',
  scopeId: 'staffScope',
  staffUserId: 'staff',
  userId: 'staff',
  instructorId: 'instructor',
  supervisorId: 'staff',
  personId: 'person',
  intakeId: 'intake',
  listId: 'merit',
  categoryId: 'seatCategory',
  applicationId: 'application',
  courseId: 'course',
  sectionId: 'section',
  enrollmentId: 'enrollment',
  gradeId: 'grade',
  studentProgramId: 'studentProgram',
  resourceId: 'resource',
  allocationId: 'allocation',
  appointmentId: 'appointment',
  grantId: 'grant',
  planId: 'plan',
  membershipId: 'membership',
  verificationId: 'verification',
  eventId: 'event',
  tokenId: 'token',
  batchId: 'batch',
  holdId: 'legalHold',
  policyId: 'policy',
  reviewId: 'review',
};
const byOffice: Record<string, Record<string, string>> = {
  admissions: { appealId: 'admissionAppeal' },
  academics: { assessmentId: 'assessment', appealId: 'gradeAppeal' },
  services: { caseId: 'facilities', requestId: 'procurement' },
  community: { caseId: 'privateCase', requestId: 'verificationRequest' },
  research: { caseId: 'thesis', id: 'deliverable', credential: 'credential' },
  reporting: { id: 'snapshot' },
  'student-support': {
    program: 'studentProgram',
    advisor: 'advisor',
    hold: 'academicHold',
    leave: 'leave',
    course: 'course',
    substitute: 'course',
    prerequisite: 'course',
    section: 'section',
    exam: 'exam',
    person: 'person',
    caseId: 'accommodation',
  },
};
export function recordSource(
  office: string,
  action: string,
  field: string,
  scope?: string
): string | undefined {
  if (office === 'academics' && field === 'term' && action !== 'create-term') return 'academicTerm';
  if (office === 'retention' && field === 'target')
    return scope === 'DOCUMENT'
      ? 'document'
      : scope === 'CANDIDATE'
        ? 'candidate'
        : scope === 'PERSON'
          ? 'person'
          : undefined;
  if (office === 'services' && action === 'library-return' && field === 'barcode')
    return 'borrowedBook';
  if (office === 'finance') {
    if (field === 'entry') return 'entry';
    if (
      field === 'target' ||
      (field === 'reference' && !['issue-challan', 'receipt'].includes(action))
    )
      return 'challan';
    if (field === 'requestId' && action !== 'request-refund') return 'refund';
    if (field === 'transactionId' && action !== 'receipt') return 'receipt';
  }
  return byOffice[office]?.[field] ?? shared[field];
}
