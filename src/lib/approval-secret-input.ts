/** Input and copy for a signed-in approver, not a device-only operator. */
export const OWN_APPROVAL_INPUT = {
  CODE: {
    secret: 'authenticator code',
    label: 'Your authenticator code',
    description: 'Enter the current 6-digit code from your authenticator app.',
    pattern: '[0-9]{6}',
    maxLength: 6,
  },
  PIN: {
    secret: 'staff PIN',
    label: 'Your staff PIN',
    description: 'Enter your 4 to 8 digit staff PIN.',
    pattern: '[0-9]{4,8}',
    maxLength: 8,
  },
} as const;

export type OwnApprovalKind = keyof typeof OWN_APPROVAL_INPUT;

export const APPROVAL_CODE_SETUP_FIRST = 'Set up your approval code first';

export function acceptsApprovalInput(value: string, pattern: string): boolean {
  return new RegExp(`^${pattern}$`).test(value);
}

/** Legacy owner checks still name the database credential as a PIN in their errors. */
export function ownerApprovalErrorMessage(message: string, codeRequired: boolean): string {
  if (!codeRequired) return message;
  switch (message) {
    case 'Enter your own PIN to confirm.':
      return OWN_APPROVAL_INPUT.CODE.description;
    case 'That PIN is not correct.':
      return 'That authenticator code is not correct.';
    case 'Your PIN is locked after too many wrong tries. Wait and try again.':
      return 'Approval is locked after too many wrong tries. Wait and try again.';
    default:
      return message;
  }
}
