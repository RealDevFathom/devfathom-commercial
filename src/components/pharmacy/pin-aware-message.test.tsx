import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { APPROVAL_CODE_SETUP_FIRST } from '@/lib/approval-secret-input';
import {
  APPROVAL_AUTHENTICATOR_SETUP_MESSAGE,
  APPROVAL_AUTHENTICATOR_SETUP_PATH,
} from '@/lib/auth/session-state';
import { NO_PIN_SET_MESSAGE, OWN_PIN_PATH } from '@/lib/pharmacy/own-pin-policy';

import { ApprovalCredentialMessage, PinAwareMessage } from './pin-aware-message';

describe('approval credential refusals', () => {
  it('keeps the counter prefix and the authenticator setup link', () => {
    const prefix = 'Refund not recorded. ';
    const message = prefix + APPROVAL_AUTHENTICATOR_SETUP_MESSAGE;
    const { container } = render(<PinAwareMessage message={message} prefix={prefix} />);

    expect(container).toHaveTextContent(message);
    expect(screen.getByRole('link', { name: 'Set up your authenticator app' })).toHaveAttribute(
      'href',
      APPROVAL_AUTHENTICATOR_SETUP_PATH
    );
  });

  it.each([APPROVAL_CODE_SETUP_FIRST, APPROVAL_AUTHENTICATOR_SETUP_MESSAGE])(
    'keeps the signed-in setup guidance for %s',
    (message) => {
      render(<ApprovalCredentialMessage message={message} />);

      expect(screen.getByRole('link', { name: APPROVAL_CODE_SETUP_FIRST })).toHaveAttribute(
        'href',
        APPROVAL_AUTHENTICATOR_SETUP_PATH
      );
    }
  );

  it('keeps the staff PIN link when that prerequisite is missing', () => {
    render(<ApprovalCredentialMessage message={NO_PIN_SET_MESSAGE} />);

    expect(screen.getByRole('link', { name: 'Set up your PIN' })).toHaveAttribute(
      'href',
      OWN_PIN_PATH
    );
  });

  it('leaves the relative lockout message as plain text', () => {
    const message = 'Day not reopened. Try again in 12 minutes.';
    const { container } = render(<ApprovalCredentialMessage message={message} />);

    expect(container).toHaveTextContent(message);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
