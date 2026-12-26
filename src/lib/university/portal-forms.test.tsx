import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Field, PortalForm, SignIn } from '@/app/apply/portal-forms';
import { ConsentForm } from '@/app/student/delegations/forms';
import { saveDelegation } from '@/app/student/delegations/actions';
import { portalLabel, portalNotice } from './portal-labels';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/app/student/delegations/actions', () => ({ saveDelegation: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

it.each(['en', 'ur'] as const)(
  'links a rejected code to the sign-in input in %s',
  async (language) => {
    const error = 'The code is incorrect or has expired.';
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ challenge: 'code-sent' }))
      .mockResolvedValueOnce(Response.json({ error, field: 'code' }, { status: 401 }));
    vi.stubGlobal('fetch', fetch);
    const { container } = render(<SignIn language={language} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'learner@example.org' } });
    fireEvent.click(screen.getByRole('button'));
    const code = await screen.findByLabelText(language === 'en' ? 'Sign-in code' : 'تصدیقی کوڈ');
    fireEvent.input(code, { target: { value: '00000000' } });
    fireEvent.submit(container.querySelector('form')!);
    await waitFor(() => expect(code).toHaveFocus());
    expect(code).toHaveAttribute('aria-invalid', 'true');
    expect(code).toHaveAccessibleDescription(portalNotice(error, language));
    expect(screen.getByRole('alert')).toHaveTextContent(portalNotice(error, language));
    fireEvent.input(code, { target: { value: '12345678' } });
    expect(code).not.toHaveAttribute('aria-invalid');
  }
);

it.each(['en', 'ur'] as const)(
  'focuses the invalid CNIC and retains the saved fields in %s',
  async (language) => {
    const error = 'Enter the 13 digits of your identification number.';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ error, field: 'number' }, { status: 400 }))
    );
    render(
      <PortalForm action="profile" label="Save" language={language}>
        <Field name="name" label="Name" />
        <Field name="number" label="CNIC" />
      </PortalForm>
    );
    const number = screen.getByLabelText('CNIC');
    fireEvent.input(screen.getByLabelText('Name'), { target: { value: 'Test applicant' } });
    fireEvent.input(number, { target: { value: '1234' } });
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(number).toHaveFocus());
    expect(number).toHaveAttribute('aria-invalid', 'true');
    expect(number).toHaveAccessibleDescription(portalNotice(error, language));
    expect(screen.getByRole('alert')).toHaveTextContent(portalNotice(error, language));
    expect(number).toHaveValue('1234');
    expect(screen.getByLabelText('Name')).toHaveValue('Test applicant');
  }
);

it('preserves Urdu consent after a rejected date, then resets on success', async () => {
  const message = portalNotice('Choose today or a later date (Pakistan time).', 'ur');
  vi.mocked(saveDelegation)
    .mockResolvedValueOnce({ ok: false, message, field: 'endsOn' })
    .mockResolvedValueOnce({ ok: true, grantId: 'saved', message: 'رضامندی محفوظ ہو گئی۔' });
  const { container } = render(<ConsentForm urdu challans={['A1']} activeGrantIds={['saved']} />);
  const email = screen.getByRole('textbox');
  const date = container.querySelector('input[type=date]')!;
  const consent = screen.getByRole('checkbox');
  const submit = screen.getByRole('button', { name: 'رسائی دیں' });
  fireEvent.input(email, { target: { value: 'guardian@example.org' } });
  fireEvent.input(date, { target: { value: '2000-01-01' } });
  fireEvent.click(consent);
  fireEvent.click(submit);
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(date).toHaveFocus();
  expect(date).toHaveAttribute('aria-invalid', 'true');
  expect(date).toHaveAccessibleDescription(message);
  expect(date).toHaveValue('2000-01-01');
  expect(email).toHaveValue('guardian@example.org');
  expect(consent).toBeChecked();
  fireEvent.input(date, { target: { value: '2099-01-01' } });
  fireEvent.click(submit);
  await screen.findByRole('status');
  expect(email).toHaveValue('');
  expect(date).toHaveValue('');
  expect(consent).not.toBeChecked();
});

it('hides a revoked consent receipt without resetting an in-progress grant', async () => {
  vi.mocked(saveDelegation).mockResolvedValueOnce({
    ok: true,
    grantId: 'saved',
    message: 'Consent recorded.',
  });
  const form = (activeGrantIds: string[]) => (
    <ConsentForm urdu={false} challans={[]} activeGrantIds={activeGrantIds} />
  );
  const { container, rerender } = render(form(['other']));
  const email = screen.getByRole('textbox');
  const date = container.querySelector('input[type=date]')!;
  const consent = screen.getByRole('checkbox');
  fireEvent.input(email, { target: { value: 'guardian@example.org' } });
  fireEvent.input(date, { target: { value: '2099-01-01' } });
  fireEvent.click(consent);
  fireEvent.click(screen.getByRole('button', { name: 'Grant access' }));
  await waitFor(() => expect(email).toHaveValue(''));
  rerender(form(['other', 'saved']));
  expect(screen.getByRole('status')).toHaveTextContent('Consent recorded.');

  fireEvent.input(email, { target: { value: 'next@example.org' } });
  fireEvent.input(date, { target: { value: '2099-02-02' } });
  fireEvent.click(consent);
  rerender(form(['other']));
  expect(screen.queryByText('Consent recorded.')).not.toBeInTheDocument();
  expect(screen.getByRole('textbox')).toHaveValue('next@example.org');
  expect(container.querySelector('input[type=date]')).toHaveValue('2099-02-02');
  expect(screen.getByRole('checkbox')).toBeChecked();
});

it('translates all hold scopes in Urdu', () => {
  expect(portalLabel('REGISTRATION', 'ur')).toBe('کورس میں اندراج');
  expect(portalLabel('CONFERRAL', 'ur')).toBe('ڈگری کا اجرا');
  expect(portalLabel('BOTH', 'ur')).toBe('کورس میں اندراج اور ڈگری کا اجرا');
});
