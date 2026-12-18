import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  CounterTenderPanel,
  type CounterTenderPanelProps,
  type CounterTenderResult,
  type KhataAccount,
} from './counter-tender-panel';

function setup(overrides: Partial<CounterTenderPanelProps> = {}) {
  const props: CounterTenderPanelProps = {
    balanceMinor: 25000,
    state: 'ready',
    requirePaymentDetails: true,
    blocked: false,
    onRetry: vi.fn(),
    onTender: vi.fn().mockResolvedValue({ status: 'accepted', message: 'Payment recorded.' }),
    ...overrides,
  };
  const view = render(<CounterTenderPanel {...props} />);
  return { ...view, props };
}

const TENDER_LABELS: Record<string, string> = {
  CASH: 'Cash',
  CARD: 'Card',
  BANK_TRANSFER: 'Bank transfer',
  KHATA: 'Khata',
  JAZZCASH: 'JazzCash',
  EASYPAISA: 'Easypaisa',
  RAAST: 'Raast',
  WALLET: 'Wallet',
  CREDIT: 'Credit (legacy)',
};

function tenderButtons() {
  return within(screen.getByRole('group', { name: 'Payment method' })).getAllByRole('button');
}

function tenderButton(type: string) {
  return within(screen.getByRole('group', { name: 'Payment method' })).getByRole('button', {
    name: TENDER_LABELS[type],
  });
}

function chooseTender(type: string) {
  fireEvent.click(tenderButton(type));
}

function enterCash() {
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '125.50' } });
  fireEvent.change(screen.getByLabelText('Cash received'), { target: { value: '200.00' } });
}

describe('DEV-618 payment panel', () => {
  it('shows the balance, split-payment guidance, and every tender option', () => {
    setup();
    expect(screen.getByText('Balance due').parentElement).toHaveTextContent('250.00');
    expect(screen.getByText('PKR')).toBeVisible();
    expect(screen.getByLabelText('Amount')).toHaveAccessibleDescription(
      /Leave blank to pay the balance due. Enter a smaller amount to split payment across payment methods./
    );
    expect(tenderButtons().map((button) => button.textContent)).toEqual([
      'Cash',
      'Card',
      'Bank transfer',
      'Khata',
    ]);
    expect(tenderButton('CASH')).toHaveAttribute('aria-pressed', 'true');
    expect(tenderButton('CARD')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('combobox', { name: 'Payment method' })).not.toBeInTheDocument();
  });

  it('keeps split payments available after the parent supplies the remaining balance', async () => {
    const { props, rerender } = setup();
    enterCash();
    expect(screen.getByText('Change').parentElement).toHaveTextContent('74.50');
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await screen.findByText('Payment recorded.');
    rerender(<CounterTenderPanel {...props} balanceMinor={12450} />);
    expect(screen.getByText('Balance due').parentElement).toHaveTextContent('124.50');
    chooseTender('BANK_TRANSFER');
    fireEvent.change(screen.getByLabelText('Transfer reference'), {
      target: { value: 'BANK-001' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await waitFor(() =>
      expect(props.onTender).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          type: 'BANK_TRANSFER',
          amountMinor: 12450,
          providerRef: 'BANK-001',
        }),
        { amount: '', cashReceived: '' }
      )
    );
  });

  it('retains parent permission and busy-state locks', () => {
    const { props } = setup({ disabled: true });
    for (const button of tenderButtons()) expect(button).toBeDisabled();
    expect(screen.getByLabelText('Amount')).toBeDisabled();
    expect(screen.getByLabelText('Amount')).not.toHaveAttribute('placeholder');
    expect(screen.getByLabelText('Cash received')).toBeDisabled();
    const button = screen.getByRole('button', { name: 'Take payment' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(props.onTender).not.toHaveBeenCalled();
  });
});

describe('DEV-714 tender buttons', () => {
  it('offers a wallet button only when the branch has its merchant details', () => {
    setup({
      manualSettings: {
        JAZZCASH: { destination: 'Till 1', allowReferenceSkip: false },
        RAAST: { destination: 'PK00MERCHANT', allowReferenceSkip: false },
      },
    });
    expect(tenderButtons().map((button) => button.textContent)).toEqual([
      'Cash',
      'Card',
      'Bank transfer',
      'Khata',
      'JazzCash',
      'Raast',
    ]);
    expect(screen.queryByRole('button', { name: 'Wallet' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Easypaisa' })).not.toBeInTheDocument();
  });

  it('switches tender on click and clears the previous wallet capture', () => {
    setup({
      manualSettings: {
        JAZZCASH: { destination: 'Till 1', allowReferenceSkip: false },
        RAAST: { destination: 'PK00MERCHANT', allowReferenceSkip: false },
      },
    });
    chooseTender('JAZZCASH');
    expect(tenderButton('JAZZCASH')).toHaveAttribute('aria-pressed', 'true');
    expect(tenderButton('CASH')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByLabelText('Cash received')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Payer’s name'), { target: { value: 'Ayesha' } });
    chooseTender('RAAST');
    expect(screen.getByLabelText('Payer’s name')).toHaveValue('');
    chooseTender('CASH');
    expect(screen.getByLabelText('Cash received')).toBeVisible();
  });

  it('says why wallets are hidden when merchant details fail to load', () => {
    const onReloadManualSettings = vi.fn();
    setup({ manualSettingsError: true, onReloadManualSettings });
    expect(tenderButtons()).toHaveLength(4);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Wallet merchant details could not be loaded'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reload merchant details' }));
    expect(onReloadManualSettings).toHaveBeenCalledTimes(1);
  });

  it('hides cached wallet buttons once a merchant-details reload fails', () => {
    const manualSettings = {
      JAZZCASH: { destination: 'Till 1', allowReferenceSkip: false },
    };
    const { props, rerender } = setup({ manualSettings });
    expect(tenderButton('JAZZCASH')).toBeVisible();
    rerender(<CounterTenderPanel {...props} manualSettingsError />);
    expect(screen.queryByRole('button', { name: 'JazzCash' })).not.toBeInTheDocument();
    expect(tenderButtons()).toHaveLength(4);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Wallet merchant details could not be loaded'
    );
  });

  it('still renders a restored Wallet attempt so it can be resolved', () => {
    setup({ initialDraft: { type: 'WALLET', amount: '', cashReceived: '' } });
    expect(tenderButton('WALLET')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/A payment provider must be connected/)).toBeVisible();
  });

  it('flags only the Cash button when the drawer is closed and keeps other tenders usable', async () => {
    const { props } = setup({ drawerOpen: false });
    const message =
      'Open the cash drawer to take cash. Other payment methods do not need the drawer.';
    expect(tenderButton('CASH')).toHaveAccessibleDescription(message);
    for (const type of ['CARD', 'BANK_TRANSFER', 'KHATA'])
      expect(tenderButton(type)).not.toHaveAccessibleDescription();
    expect(screen.getAllByText(message)).toHaveLength(1);
    enterCash();
    const take = screen.getByRole('button', { name: 'Take payment' });
    expect(take).toBeDisabled();
    expect(take).toHaveAccessibleDescription(new RegExp(message));
    fireEvent.click(take);
    expect(props.onTender).not.toHaveBeenCalled();

    chooseTender('BANK_TRANSFER');
    fireEvent.change(screen.getByLabelText('Transfer reference'), {
      target: { value: 'BANK-001' },
    });
    expect(take).toBeEnabled();
    expect(take).not.toHaveAccessibleDescription(new RegExp(message));
    fireEvent.click(take);
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'BANK_TRANSFER',
          amountMinor: 12550,
          providerRef: 'BANK-001',
        }),
        { amount: '125.50', cashReceived: '' }
      )
    );
  });

  it.each([true, undefined])('shows no drawer message when the drawer is %s', (drawerOpen) => {
    setup({ drawerOpen });
    expect(tenderButton('CASH')).not.toHaveAccessibleDescription();
    enterCash();
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeEnabled();
  });
});

describe('#710 Raast / wallet counter controls', () => {
  it.each(['RAAST', 'JAZZCASH', 'EASYPAISA'])(
    'shows %s merchant details and requires payer plus reference',
    async (type) => {
      const onTender = vi
        .fn()
        .mockResolvedValue({ status: 'accepted', message: 'Payment recorded.' });
      setup({
        onTender,
        manualSettings: {
          [type]: {
            destination: 'PK00MERCHANT',
            qrImageDataUrl: 'data:image/png;base64,aGVsbG8=',
            allowReferenceSkip: false,
          },
        },
      });
      chooseTender(type);
      expect(screen.getByAltText(`${type} merchant QR`)).toBeVisible();
      expect(screen.getByText('PKR 250.00')).toBeVisible();
      expect(screen.getByText('PK00MERCHANT')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
      fireEvent.change(screen.getByLabelText('Payer’s name'), { target: { value: 'Ayesha' } });
      fireEvent.change(screen.getByLabelText('Transaction ID (last 4–6 digits)'), {
        target: { value: '123' },
      });
      expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
      fireEvent.change(screen.getByLabelText('Transaction ID (last 4–6 digits)'), {
        target: { value: '001234' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
      await waitFor(() =>
        expect(onTender).toHaveBeenCalledWith(
          { type, amountMinor: 25000, payerName: 'Ayesha', providerRef: '001234' },
          { amount: '', cashReceived: '' }
        )
      );
    }
  );
  it('QA 07.12: explains the missing payer details in shop words', () => {
    setup({
      manualSettings: { RAAST: { destination: 'Till 123', allowReferenceSkip: false } },
    });
    chooseTender('RAAST');
    const button = screen.getByRole('button', { name: 'Take payment' });
    expect(button).toHaveAccessibleDescription(/4–6 digits of the transaction number/);
    expect(button).not.toHaveAccessibleDescription(/reference skip|transaction ID digits/);
  });
  it('shows an explicit skip only when branch policy allows it', async () => {
    const { props } = setup({
      manualSettings: { RAAST: { destination: 'Till 123', allowReferenceSkip: true } },
    });
    chooseTender('RAAST');
    fireEvent.change(screen.getByLabelText('Payer’s name'), { target: { value: 'Ayesha' } });
    fireEvent.click(screen.getByLabelText('Skip reference under branch policy'));
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledWith(
        { type: 'RAAST', amountMinor: 25000, payerName: 'Ayesha', referenceSkipped: true },
        expect.anything()
      )
    );
  });
  it.each([{ manualSettingsLoading: true }, { manualSettingsError: true }, {}])(
    'fails closed for unavailable merchant settings (%j)',
    (state) => {
      setup({ ...state, initialDraft: { type: 'RAAST', amount: '', cashReceived: '' } });
      expect(tenderButton('RAAST')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
    }
  );
});

describe('CounterTenderPanel acknowledgement', () => {
  it.each(['rejected', 'unknown'] as const)('preserves exact cash input on %s', async (status) => {
    const onTender = vi.fn().mockResolvedValue({ status, message: `Payment ${status}.` });
    setup({ onTender });
    enterCash();
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await screen.findByText(`Payment ${status}.`);
    expect(screen.getByLabelText('Amount')).toHaveValue('125.50');
    expect(screen.getByLabelText('Cash received')).toHaveValue('200.00');
    expect(tenderButton('CASH')).toHaveAttribute('aria-pressed', 'true');
    expect(onTender).toHaveBeenCalledExactlyOnceWith(
      {
        type: 'CASH',
        amountMinor: 12550,
        cashReceivedMinor: 20000,
      },
      { amount: '125.50', cashReceived: '200.00' }
    );
    if (status === 'unknown') {
      expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
      for (const button of tenderButtons()) expect(button).toBeDisabled();
    }
  });

  it('#2387 tender notice follows a newer balance and stays cleared through retry', async () => {
    const first = 'This bill changed. New balance: Rs 260.00';
    const newer = 'This bill changed. New balance: Rs 270.00';
    const fresh = 'This bill changed. New balance: Rs 150.00';
    let finish!: (value: CounterTenderResult) => void;
    const onTender = vi
      .fn()
      .mockResolvedValueOnce({ status: 'rejected', message: first, billChanged: true })
      .mockReturnValueOnce(new Promise<CounterTenderResult>((resolve) => (finish = resolve)));
    const { props, rerender } = setup({ onTender });
    const update = (balanceMinor: number, balanceAnnouncement: string) =>
      rerender(
        <CounterTenderPanel
          {...props}
          balanceMinor={balanceMinor}
          balanceAnnouncement={balanceAnnouncement}
        />
      );
    const status = screen.getByRole('status');
    const pay = screen.getByRole('button', { name: 'Take payment' });
    enterCash();
    await act(async () => {
      fireEvent.click(pay);
      update(26000, first);
    });
    expect(status).toHaveTextContent(first);
    status.focus();
    update(27000, newer);
    expect(screen.queryByText(first)).not.toBeInTheDocument();
    expect(status).toHaveFocus();
    expect(status).toHaveTextContent(newer);
    expect(pay).toHaveAccessibleDescription(new RegExp(`^${newer.replaceAll('.', '[.]')} ?$`));

    fireEvent.click(pay);
    update(27000, '');
    expect(status).toHaveTextContent('Taking payment…');
    expect(screen.queryByText(newer)).not.toBeInTheDocument();
    await act(async () => finish({ status: 'accepted', message: 'Payment recorded.' }));
    update(14450, '');
    expect(status).toHaveTextContent('Payment recorded.');
    expect(screen.queryByText(newer)).not.toBeInTheDocument();
    update(15000, fresh);
    expect(screen.getByText(fresh)).toBeVisible();
    expect(screen.queryByText(newer)).not.toBeInTheDocument();
  });

  it('#2387 tender notice keeps an independent refusal alongside an automatic update', async () => {
    const onTender = vi.fn().mockResolvedValue({ status: 'rejected', message: 'Payment refused.' });
    const { props, rerender } = setup({ onTender });
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    const status = await screen.findByText('Payment refused.');
    const notice = 'This bill changed. New balance: Rs 260.00';
    rerender(<CounterTenderPanel {...props} balanceMinor={26000} balanceAnnouncement={notice} />);
    expect(status).toBeVisible();
    expect(status).toHaveTextContent('Payment refused.');
    expect(screen.getByText(notice)).toBeVisible();
  });

  it('awaits acceptance, announces pending, and ignores duplicate activation', async () => {
    let resolve!: (value: CounterTenderResult) => void;
    const onTender = vi.fn(
      () =>
        new Promise<CounterTenderResult>((done) => {
          resolve = done;
        })
    );
    setup({ onTender });
    enterCash();
    const button = screen.getByRole('button', { name: 'Take payment' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onTender).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('Taking payment… Keep this bill open.');
    expect(screen.getByLabelText('Amount')).toHaveValue('125.50');
    expect(screen.getByLabelText('Cash received')).toHaveValue('200.00');
    expect(screen.getByLabelText('Amount')).toBeDisabled();
    await act(async () => resolve({ status: 'accepted', message: 'Payment recorded.' }));
    expect(screen.getByLabelText('Amount')).toHaveValue('');
    // DEV-499: the typed 200.00 is cleared; the field follows the balance due again.
    expect(screen.getByLabelText('Cash received')).toHaveValue('250.00');
    expect(screen.getByRole('status')).toHaveTextContent('Payment recorded.');
  });

  it('DEV-641: says a queued payment waits for the connection', async () => {
    let resolve!: (value: CounterTenderResult) => void;
    const onTender = vi.fn(
      () =>
        new Promise<CounterTenderResult>((done) => {
          resolve = done;
        })
    );
    const { props, rerender } = setup({ onTender, queued: true });
    expect(screen.getByRole('status')).not.toHaveTextContent(/Offline/);
    enterCash();
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    expect(screen.getByRole('status')).toHaveTextContent(
      'Offline — this payment will be sent when the connection returns. Keep this bill open and do not take the money again.'
    );
    rerender(<CounterTenderPanel {...props} onTender={onTender} queued={false} />);
    expect(screen.getByRole('status')).toHaveTextContent('Taking payment… Keep this bill open.');
    await act(async () => resolve({ status: 'accepted', message: 'Payment recorded.' }));
    expect(screen.getByRole('status')).toHaveTextContent('Payment recorded.');
  });

  it('keeps cash change prominent after acceptance until the next bill mounts', async () => {
    const { rerender, props } = setup({ balanceMinor: 5000 });
    fireEvent.change(screen.getByLabelText('Cash received'), { target: { value: '100.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));

    await screen.findByText('Payment recorded.');
    rerender(<CounterTenderPanel {...props} balanceMinor={0} state="settled" />);

    expect(screen.getByText('Change due').parentElement).toHaveTextContent('50.00');
    expect(screen.getByText('Change due').parentElement?.parentElement).toHaveTextContent('PKR');
    expect(screen.getByLabelText('Cash received')).toHaveValue('');

    rerender(<CounterTenderPanel key="next-bill" {...props} />);
    expect(screen.queryByText('Change due')).not.toBeInTheDocument();
  });

  it('treats a thrown callback as unknown and prevents replay', async () => {
    const onTender = vi.fn().mockRejectedValue(new Error('Disconnected'));
    setup({ onTender });
    enterCash();
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await screen.findByText(/Payment outcome is unknown/);
    expect(screen.getByLabelText('Amount')).toHaveValue('125.50');
    expect(screen.getByLabelText('Cash received')).toHaveValue('200.00');
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    expect(onTender).toHaveBeenCalledTimes(1);
  });

  // DEV-713: CARD now needs slip details; see the manual card tender tests.
  it.each(['BANK_TRANSFER'])('keeps rejected %s selection and amount', async (type) => {
    const onTender = vi.fn().mockResolvedValue({ status: 'rejected', message: 'Payment refused.' });
    setup({ onTender });
    chooseTender(type);
    fireEvent.change(screen.getByLabelText('Transfer reference'), {
      target: { value: 'BANK-001' },
    });
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '125.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await screen.findByText('Payment refused.');
    expect(tenderButton(type)).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Amount')).toHaveValue('125.50');
    expect(screen.getByLabelText('Transfer reference')).toHaveValue('BANK-001');
    expect(onTender).toHaveBeenCalledExactlyOnceWith(
      { type, amountMinor: 12550, providerRef: 'BANK-001' },
      { amount: '125.50', cashReceived: '' }
    );
  });
});

describe('DEV-1045 optional payment details', () => {
  it.each(['reference', 'approval code'])(
    'blocks a card with only the %s and explains how to complete or clear the pair',
    async (detail) => {
      const { props } = setup({ requirePaymentDetails: false });
      chooseTender('CARD');
      const reference = screen.getByLabelText('Card last 4 digits or terminal reference');
      const approval = screen.getByLabelText('Approval code');
      const pay = screen.getByRole('button', { name: 'Take payment' });
      const referenceFirst = detail === 'reference';
      const entered = referenceFirst ? reference : approval;
      const missing = referenceFirst ? approval : reference;
      const message = referenceFirst
        ? /Enter the approval code or clear the card reference/
        : /Enter the card reference or clear the approval code/;
      const value = referenceFirst ? '4242' : 'A1B2C3';
      fireEvent.change(entered, { target: { value } });
      expect(missing).toHaveAttribute('aria-invalid', 'true');
      expect(missing).toHaveAccessibleDescription(message);
      expect(entered).not.toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByText(message)).toBeVisible();
      expect(pay).toHaveAccessibleDescription(message);
      expect(pay).toBeDisabled();
      fireEvent.keyDown(entered, { key: 'Enter' });
      fireEvent.click(pay);
      expect(props.onTender).not.toHaveBeenCalled();

      fireEvent.change(entered, { target: { value: '' } });
      expect(pay).toBeEnabled();
      expect(missing).not.toHaveAttribute('aria-invalid', 'true');
      expect(screen.queryByText(message)).not.toBeInTheDocument();

      fireEvent.change(entered, { target: { value } });
      fireEvent.change(missing, { target: { value: referenceFirst ? 'A1B2C3' : '4242' } });
      expect(pay).toBeEnabled();
      expect(screen.queryByText(message)).not.toBeInTheDocument();
      fireEvent.keyDown(missing, { key: 'Enter' });
      await screen.findByText('Payment recorded.');
      expect(props.onTender).toHaveBeenCalledExactlyOnceWith(
        { type: 'CARD', amountMinor: 25000, providerRef: '4242', approvalCode: 'A1B2C3' },
        { amount: '', cashReceived: '' }
      );
    }
  );

  it.each(['CARD', 'BANK_TRANSFER'])(
    'submits %s with empty details when the branch does not require them',
    async (type) => {
      const { props } = setup({ requirePaymentDetails: false });
      chooseTender(type);
      const pay = screen.getByRole('button', { name: 'Take payment' });
      expect(pay).toBeEnabled();
      fireEvent.click(pay);
      await waitFor(() =>
        expect(props.onTender).toHaveBeenCalledExactlyOnceWith(
          { type, amountMinor: 25000 },
          { amount: '', cashReceived: '' }
        )
      );
    }
  );
});

describe('DEV-713 manual card tender', () => {
  it('takes a terminal card with reference and approval code, no provider wording', async () => {
    const { props } = setup();
    chooseTender('CARD');
    expect(screen.queryByText(/A payment provider must be connected/)).not.toBeInTheDocument();
    expect(screen.getByText(/recorded as the person who confirmed this payment/)).toBeVisible();
    const button = screen.getByRole('button', { name: 'Take payment' });
    expect(button).toBeDisabled();
    const reference = screen.getByLabelText('Card last 4 digits or terminal reference');
    fireEvent.change(reference, { target: { value: '4242' } });
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Approval code'), { target: { value: 'A' } });
    expect(screen.getByLabelText('Approval code')).toHaveAttribute('aria-invalid', 'true');
    expect(button).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Approval code'), { target: { value: 'A1B2C3' } });
    // A full card number is refused before any payment is sent.
    fireEvent.change(reference, { target: { value: '4242424242424242' } });
    expect(reference).toHaveAttribute('aria-invalid', 'true');
    expect(button).toBeDisabled();
    fireEvent.change(reference, { target: { value: '4242' } });
    fireEvent.click(button);
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledExactlyOnceWith(
        { type: 'CARD', amountMinor: 25000, providerRef: '4242', approvalCode: 'A1B2C3' },
        { amount: '', cashReceived: '' }
      )
    );
    await screen.findByText('Payment recorded.');
    expect(screen.getByLabelText('Approval code')).toHaveValue('');
  });

  it('keeps a rejected card selection, amount and slip details', async () => {
    const onTender = vi.fn().mockResolvedValue({ status: 'rejected', message: 'Payment refused.' });
    setup({ onTender });
    chooseTender('CARD');
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '125.50' } });
    fireEvent.change(screen.getByLabelText('Card last 4 digits or terminal reference'), {
      target: { value: 'RRN123456' },
    });
    fireEvent.change(screen.getByLabelText('Approval code'), { target: { value: '0042' } });
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await screen.findByText('Payment refused.');
    expect(tenderButton('CARD')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Amount')).toHaveValue('125.50');
    expect(screen.getByLabelText('Approval code')).toHaveValue('0042');
    expect(onTender).toHaveBeenCalledExactlyOnceWith(
      { type: 'CARD', amountMinor: 12550, providerRef: 'RRN123456', approvalCode: '0042' },
      { amount: '125.50', cashReceived: '' }
    );
  });

  it('clears card slip details when another tender is chosen', () => {
    setup();
    chooseTender('CARD');
    fireEvent.change(screen.getByLabelText('Approval code'), { target: { value: 'A1B2' } });
    chooseTender('BANK_TRANSFER');
    chooseTender('CARD');
    expect(screen.getByLabelText('Approval code')).toHaveValue('');
  });
});

describe('DEV-713 wallet is its own tender, separate from card', () => {
  it('shows enabled wallets in their own Wallet group, apart from Card', () => {
    setup({
      manualSettings: {
        JAZZCASH: { destination: '', allowReferenceSkip: false },
        RAAST: { destination: '', allowReferenceSkip: false },
      },
    });
    const wallet = screen.getByRole('group', { name: 'Wallet' });
    expect(
      within(wallet)
        .getAllByRole('button')
        .map((button) => button.textContent)
    ).toEqual(['JazzCash', 'Raast']);
    expect(within(wallet).queryByRole('button', { name: 'Card' })).not.toBeInTheDocument();
    chooseTender('CARD');
    expect(
      screen.getByText(/Take JazzCash, Easypaisa or Raast under Wallet, not Card/)
    ).toBeVisible();
    expect(screen.queryByText(/wallet tap/)).not.toBeInTheDocument();
    chooseTender('JAZZCASH');
    expect(screen.queryByLabelText('Approval code')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Transaction ID (last 4–6 digits)')).toBeVisible();
  });

  it('shows no Wallet group when the branch has enabled no wallet', () => {
    setup({ manualSettings: {} });
    expect(screen.queryByRole('group', { name: 'Wallet' })).not.toBeInTheDocument();
  });
});

describe('DEV-713 wallets enabled without merchant details', () => {
  it('takes an enabled wallet with no IBAN, till number or QR on file', async () => {
    const { props } = setup({
      manualSettings: { EASYPAISA: { destination: '', allowReferenceSkip: false } },
    });
    chooseTender('EASYPAISA');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText(/you are recorded as the person who confirmed it/)).toBeVisible();
    fireEvent.change(screen.getByLabelText('Payer’s name'), { target: { value: 'Bilal' } });
    fireEvent.change(screen.getByLabelText('Transaction ID (last 4–6 digits)'), {
      target: { value: '9876' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledWith(
        { type: 'EASYPAISA', amountMinor: 25000, payerName: 'Bilal', providerRef: '9876' },
        expect.anything()
      )
    );
  });

  it('offers no wallet button while merchant settings are still loading', () => {
    setup({
      manualSettingsLoading: true,
      manualSettings: { RAAST: { destination: '', allowReferenceSkip: false } },
    });
    expect(tenderButtons().map((button) => button.textContent)).toEqual([
      'Cash',
      'Card',
      'Bank transfer',
      'Khata',
    ]);
  });
});

describe('CounterTenderPanel bill and interaction states', () => {
  it('restores exact amounts read-only and uses a separate outcome check', async () => {
    const onCheckOutcome = vi
      .fn()
      .mockResolvedValue({ status: 'unknown', message: 'Still unconfirmed.' });
    const { props } = setup({
      state: 'error',
      initialDraft: { type: 'CASH', amount: ' 00125.50 ', cashReceived: '200.00' },
      recoveryOutcome: { status: 'unknown', message: 'Check the saved payment.' },
      onCheckOutcome,
    });
    expect(screen.getByLabelText('Amount')).toHaveValue(' 00125.50 ');
    expect(screen.getByLabelText('Amount')).toBeDisabled();
    const button = screen.getByRole('button', { name: 'Check payment outcome' });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(onCheckOutcome).toHaveBeenCalledTimes(1));
    expect(props.onTender).not.toHaveBeenCalled();
    expect(button).toHaveFocus();
  });

  it('clears recovered input only after an accepted check', async () => {
    const onCheckOutcome = vi
      .fn()
      .mockResolvedValue({ status: 'accepted', message: 'Payment recorded.' });
    setup({
      state: 'stale',
      initialDraft: { type: 'CASH', amount: '125.50', cashReceived: '200.00' },
      onCheckOutcome,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Check payment outcome' }));
    await screen.findByText('Payment recorded.');
    expect(screen.getByLabelText('Amount')).toHaveValue('');
    expect(screen.getByLabelText('Cash received')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
    expect(screen.getByRole('status')).toHaveFocus();
  });

  it('preserves recovered inputs and handles a thrown outcome reader', async () => {
    setup({
      state: 'error',
      initialDraft: { type: 'CASH', amount: '125.50', cashReceived: '200.00' },
      onCheckOutcome: vi.fn().mockRejectedValue(new Error('Read failed')),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Check payment outcome' }));
    await screen.findByText(/Payment outcome could not be checked/);
    expect(screen.getByLabelText('Amount')).toHaveValue('125.50');
    expect(screen.getByLabelText('Cash received')).toHaveValue('200.00');
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
  });

  it.each(['idle', 'loading', 'error', 'stale', 'unavailable', 'ready'] as const)(
    'does not infer settlement from zero in %s state',
    (state) => {
      setup({ state, balanceMinor: 0 });
      expect(screen.queryByText('Settled')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
    }
  );

  it('requires an explicit settled state and a known zero balance', () => {
    const { rerender, props } = setup({ state: 'settled', balanceMinor: null });
    expect(screen.queryByText('Settled')).not.toBeInTheDocument();
    rerender(<CounterTenderPanel {...props} balanceMinor={0} />);
    expect(screen.getByText('Settled')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
  });

  it('explains locked methods and hides the previous amount until the balance is verified', () => {
    const { rerender, props } = setup({ drawerOpen: false });
    const amount = screen.getByLabelText('Amount');
    expect(amount).toHaveAttribute('placeholder', '250.00');
    rerender(<CounterTenderPanel {...props} state="error" />);
    const reason = 'Locked until the bill balance is verified.';
    const methods = screen.getByRole('group', { name: 'Payment method' });
    expect(within(methods).getByText(reason)).toBeVisible();
    for (const button of tenderButtons()) {
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(/Locked until the bill balance is verified/);
    }
    expect(tenderButton('CASH')).toHaveAccessibleDescription(/Open the cash drawer/);
    expect(screen.getByText('Balance due').parentElement).toHaveTextContent('Unavailable');
    expect(amount).toBeDisabled();
    expect(amount).not.toHaveAttribute('placeholder');
    expect(amount).toHaveAccessibleDescription(/Leave blank to pay the balance due/);
    rerender(<CounterTenderPanel {...props} balanceMinor={12500} />);
    expect(amount).toHaveAttribute('placeholder', '125.00');
    expect(within(methods).queryByText(reason)).toBeNull();
    expect(tenderButton('CARD')).not.toHaveAccessibleDescription();
  });

  it('preserves input through a failed read and only enables a known ready bill', () => {
    const { rerender, props } = setup();
    enterCash();
    rerender(<CounterTenderPanel {...props} state="error" error="Access could not be verified." />);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh bill' }));
    expect(props.onRetry).toHaveBeenCalledTimes(1);
    expect(props.onTender).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
    expect(screen.getByLabelText('Amount')).toHaveValue('125.50');
    expect(screen.getByLabelText('Amount')).not.toHaveAttribute('placeholder');
    expect(screen.getByLabelText('Amount')).toHaveAccessibleDescription(
      /Access could not be verified/
    );
    rerender(<CounterTenderPanel {...props} state="loading" />);
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
    rerender(<CounterTenderPanel {...props} />);
    expect(screen.getByLabelText('Amount')).toHaveValue('125.50');
    expect(screen.getByLabelText('Cash received')).toHaveValue('200.00');
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeEnabled();
  });

  it.each(['100.00', 'abc', '200.001'])('rejects short or invalid entered cash %s', (cash) => {
    const { props } = setup();
    enterCash();
    fireEvent.change(screen.getByLabelText('Cash received'), { target: { value: cash } });
    expect(screen.getByLabelText('Cash received')).toHaveAttribute('aria-invalid', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    expect(props.onTender).not.toHaveBeenCalled();
  });

  it('shares one short-cash alert with both controls when the bill balance rises', () => {
    const { props, rerender } = setup();
    const cash = screen.getByLabelText('Cash received');
    const pay = screen.getByRole('button', { name: 'Take payment' });
    const notice = 'This bill changed. New balance: Rs 260.00';
    const short = 'Cash received is less than the payment amount.';
    fireEvent.change(cash, { target: { value: '255.00' } });
    expect(pay).toBeEnabled();
    rerender(<CounterTenderPanel {...props} balanceMinor={26000} balanceAnnouncement={notice} />);

    expect(screen.getAllByText(short)).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent(notice);
    expect(cash).toHaveValue('255.00');
    for (const [value, message] of [
      ['255.00', short],
      ['', 'Enter the cash received or choose Exact.'],
      ['260.001', 'Use at most 2 decimal places, for example 125.50.'],
    ] as const) {
      if (message !== short) fireEvent.change(cash, { target: { value } });
      const alert = screen.getByText(message);
      expect(alert).toBeVisible();
      expect(alert).toHaveAttribute('role', 'alert');
      expect(alert).toHaveAttribute('id', 'tender-cash-error');
      expect(cash).toHaveAttribute('aria-invalid', 'true');
      expect(pay).toBeDisabled();
      for (const control of [cash, pay]) {
        expect(control.getAttribute('aria-describedby')?.split(/\s+/)).toContain(alert.id);
        expect(control).toHaveAccessibleDescription(
          new RegExp(`^${notice.replaceAll('.', '[.]')}\\s+${message.replaceAll('.', '[.]')}$`)
        );
      }
      if (message !== short) expect(screen.queryByText(short)).not.toBeInTheDocument();
    }

    fireEvent.change(cash, { target: { value: '260.00' } });
    expect(cash).not.toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(pay).toBeEnabled();
    const statusOnly = new RegExp(`^${notice.replaceAll('.', '[.]')}\\s*$`);
    expect(cash).toHaveAccessibleDescription(statusOnly);
    expect(pay).toHaveAccessibleDescription(statusOnly);
    expect(props.onTender).not.toHaveBeenCalled();
  });

  it('uses one pack remedy across tender types', () => {
    const blockedReason = 'Open More, then Pack check to scan a matching pack.';
    const { props } = setup({ blocked: true, blockedReason });
    enterCash();
    const pay = screen.getByRole('button', { name: 'Take payment' });
    for (const type of ['CASH', 'KHATA']) {
      chooseTender(type);
      expect(pay).toBeDisabled();
      fireEvent.click(pay);
      expect(props.onTender).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent(blockedReason);
      expect(screen.queryByText(/prescription panel/)).toBeNull();
      expect(pay).toHaveAccessibleDescription(
        /^\s*Payment locked\s+This bill carries an unresolved safety block\. Open More, then Pack check to scan a matching pack\.\s*$/
      );
    }
  });

  it('keeps the safety block across tender types', () => {
    const { props } = setup({ blocked: true });
    enterCash();
    chooseTender('KHATA');
    expect(screen.getByText('Payment locked')).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('unresolved safety block');
    const button = screen.getByRole('button', { name: 'Take payment' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/Payment locked.*unresolved safety block/);
    fireEvent.click(button);
    expect(props.onTender).not.toHaveBeenCalled();
  });

  it.each(['Enter', ' '])('uses one native button activation for %s', async (key) => {
    const { props } = setup();
    enterCash();
    const button = screen.getByRole('button', { name: 'Take payment' });
    button.focus();
    fireEvent.keyDown(button, { key });
    fireEvent.keyUp(button, { key });
    // jsdom does not synthesize the browser's native keyboard click.
    fireEvent.click(button);
    await waitFor(() => expect(props.onTender).toHaveBeenCalledTimes(1));
    expect(button).toHaveFocus();
  });
});

describe('family Khata tender', () => {
  const account = {
    id: 'family-a',
    displayName: 'Family A',
    balanceMinor: 500,
    creditLimitMinor: 1000,
  };
  it.each([{ code: 'FORBIDDEN' }, { httpStatus: 403 }])(
    'explains a denied Khata lookup (%j) without offering signup or payment',
    async (data) => {
      const { props } = setup({
        loadKhataAccounts: vi.fn().mockRejectedValue({ data }),
        signUpKhata: vi.fn(),
      });
      chooseTender('KHATA');
      const message =
        "You don't have access to Khata accounts. Ask a manager or owner to check your access.";
      expect(await screen.findByRole('alert')).toHaveTextContent(message);
      expect(screen.queryByText(/Refresh the bill and retry/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Choose a family Khata account before/)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Open Khata account' })).not.toBeInTheDocument();
      const take = screen.getByRole('button', { name: 'Take payment' });
      expect(take).toBeDisabled();
      expect(take).toHaveAccessibleDescription(expect.stringContaining(message));
      expect(props.onTender).not.toHaveBeenCalled();
    }
  );

  it('keeps the Khata retry message for a network failure, regardless of error text', async () => {
    setup({
      loadKhataAccounts: vi.fn().mockRejectedValue(new Error('Network error (403 FORBIDDEN)')),
    });
    chooseTender('KHATA');
    const message = 'Khata accounts could not be loaded. Refresh the bill and retry.';
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    const take = screen.getByRole('button', { name: 'Take payment' });
    expect(take).toBeDisabled();
    expect(take).toHaveAccessibleDescription(expect.stringContaining(message));
  });

  it('ignores a late Khata denial after a newer lookup succeeds', async () => {
    let refuse!: (error: unknown) => void;
    const pending = new Promise<never>((_, reject) => {
      refuse = reject;
    });
    const { props, rerender } = setup({
      balanceMinor: 250,
      loadKhataAccounts: () => pending,
    });
    chooseTender('KHATA');
    expect(screen.getByText('Loading Khata ledger…')).toBeVisible();
    rerender(<CounterTenderPanel {...props} loadKhataAccounts={async () => [account]} />);
    await screen.findByText(/Ledger balance/);
    await act(async () => {
      refuse({ data: { code: 'FORBIDDEN' } });
      await pending.catch(() => undefined);
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeEnabled();
  });

  it('#2397 drops the previous payer’s approval when the linked customer changes', async () => {
    const loadKhataAccounts = vi.fn().mockResolvedValue([account]);
    const { props, rerender } = setup({
      loadKhataAccounts,
      khataCustomerId: 'customer-a',
      loadKhataApprovers: vi.fn().mockResolvedValue([{ id: 'manager', name: 'Sana', self: false }]),
      reauthenticateOwner: vi.fn(),
    });
    chooseTender('KHATA');
    const allow = () => screen.getByLabelText('Owner or manager: authorize limit increase');
    const passwordMode = () =>
      screen.getByLabelText('I am the only owner or manager: re-enter my password');
    const password = () => screen.getByLabelText('Your password (current account)');
    const reason = () => screen.getByLabelText('Reason for exceeding the limit');
    const totp = () => screen.getByLabelText('Authentication or recovery code (if enabled)');
    await screen.findByText(/Ledger balance/);
    fireEvent.click(allow());
    await screen.findByRole('option', { name: 'Sana' });
    fireEvent.change(reason(), { target: { value: 'Paying tomorrow' } });
    fireEvent.change(screen.getByLabelText('Approving manager or owner'), {
      target: { value: 'manager' },
    });
    fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '246813' } });
    fireEvent.click(passwordMode());
    fireEvent.change(password(), { target: { value: 'test-only-password' } });
    fireEvent.change(totp(), { target: { value: '123456' } });
    loadKhataAccounts.mockResolvedValue([{ ...account, id: 'family-b', displayName: 'Family B' }]);
    rerender(<CounterTenderPanel {...props} khataCustomerId="customer-b" />);
    await screen.findByRole('option', { name: 'Family B' });
    expect(allow()).not.toBeChecked();
    fireEvent.click(allow());
    expect(reason()).toHaveValue('');
    expect(passwordMode()).not.toBeChecked();
    await screen.findByRole('option', { name: 'Sana' });
    expect(screen.getByLabelText('Approving manager or owner')).toHaveValue('');
    expect(screen.getByLabelText('Authenticator code')).toHaveValue('');
    fireEvent.click(passwordMode());
    expect(password()).toHaveValue('');
    expect(totp()).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
  });

  it('blocks over-limit payment until an owner or manager gives a reason and re-enters their password', async () => {
    const reauthenticateOwner = vi.fn().mockResolvedValue(undefined);
    const { props } = setup({
      loadKhataAccounts: vi.fn().mockResolvedValue([account]),
      reauthenticateOwner,
    });
    chooseTender('KHATA');
    await screen.findByText(/Ledger balance/);
    const take = screen.getByRole('button', { name: 'Take payment' });
    expect(take).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Owner or manager: authorize limit increase'));
    fireEvent.click(screen.getByLabelText('I am the only owner or manager: re-enter my password'));
    fireEvent.change(screen.getByLabelText('Your password (current account)'), {
      target: { value: 'test-only-password' },
    });
    // DEV-290: the reason is required before the approval can be sent.
    expect(take).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Reason for exceeding the limit'), {
      target: { value: '   ' },
    });
    expect(take).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Reason for exceeding the limit'), {
      target: { value: '  Regular family, paying Friday ' },
    });
    expect(take).toBeEnabled();
    fireEvent.click(take);
    await screen.findByText('Payment recorded.');
    expect(reauthenticateOwner).toHaveBeenCalledWith('test-only-password', '');
    expect(props.onTender).toHaveBeenCalledWith(
      {
        type: 'KHATA',
        amountMinor: 25000,
        familyAccountId: 'family-a',
        ownerOverride: true,
        overrideReason: 'Regular family, paying Friday',
      },
      { amount: '', cashReceived: '' }
    );
  });
  it('does not dispatch when reauthentication fails', async () => {
    const { props } = setup({
      loadKhataAccounts: vi.fn().mockResolvedValue([account]),
      reauthenticateOwner: vi.fn().mockRejectedValue(new Error('denied')),
    });
    chooseTender('KHATA');
    await screen.findByText(/Ledger balance/);
    fireEvent.click(screen.getByLabelText('Owner or manager: authorize limit increase'));
    fireEvent.click(screen.getByLabelText('I am the only owner or manager: re-enter my password'));
    fireEvent.change(screen.getByLabelText('Reason for exceeding the limit'), {
      target: { value: 'Paying on Friday' },
    });
    fireEvent.change(screen.getByLabelText('Your password (current account)'), {
      target: { value: 'wrong' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await screen.findByText(/Owner or manager re-authentication failed/);
    expect(props.onTender).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Your password (current account)')).toHaveValue('');
    // The reason is kept so a retry does not lose it.
    expect(screen.getByLabelText('Reason for exceeding the limit')).toHaveValue('Paying on Friday');
  });
  it('DEV-290: a manager approves at the till with their own PIN, which is never kept', async () => {
    const reauthenticateOwner = vi.fn();
    const loadKhataApprovers = vi
      .fn()
      .mockResolvedValue([{ id: 'staff-manager', name: 'Manager Sana', self: false }]);
    const { props } = setup({
      loadKhataAccounts: vi.fn().mockResolvedValue([account]),
      reauthenticateOwner,
      loadKhataApprovers,
    });
    chooseTender('KHATA');
    await screen.findByText(/Ledger balance/);
    const take = screen.getByRole('button', { name: 'Take payment' });
    fireEvent.click(screen.getByLabelText('Owner or manager: authorize limit increase'));
    // The till's PIN approval is the default method.
    expect(screen.getByLabelText('Manager or owner authenticator code at this till')).toBeChecked();
    expect(screen.queryByLabelText('Your password (current account)')).not.toBeInTheDocument();
    await screen.findByRole('option', { name: 'Manager Sana' });
    expect(loadKhataApprovers).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText('Reason for exceeding the limit'), {
      target: { value: 'Paying on Friday' },
    });
    expect(screen.getByLabelText('Authenticator code')).toBeDisabled();
    expect(screen.getByLabelText('Authenticator code')).toHaveAccessibleDescription(
      // DEV-961: on by default, the approver enters the current code from their app.
      /6-digit code from their authenticator app/
    );
    fireEvent.change(screen.getByLabelText('Approving manager or owner'), {
      target: { value: 'staff-manager' },
    });
    fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '12a' } });
    expect(screen.getByLabelText('Authenticator code')).toHaveValue('12');
    expect(take).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: '246813' } });
    expect(take).toBeEnabled();
    fireEvent.click(take);
    await screen.findByText('Payment recorded.');
    expect(reauthenticateOwner).not.toHaveBeenCalled();
    expect(props.onTender).toHaveBeenCalledWith(
      {
        type: 'KHATA',
        amountMinor: 25000,
        familyAccountId: 'family-a',
        ownerOverride: true,
        overrideReason: 'Paying on Friday',
        overLimitApproval: { staffProfileId: 'staff-manager', pin: '246813' },
      },
      { amount: '', cashReceived: '' }
    );
    expect(screen.getByLabelText('Authenticator code')).toHaveValue('');
  });
  it('DEV-290: offers a solo owner their own profile and explains a missing approver', async () => {
    const loadKhataApprovers = vi
      .fn()
      .mockResolvedValueOnce([{ id: 'staff-owner', name: 'Owner Ali', self: true }])
      .mockResolvedValueOnce([]);
    setup({
      loadKhataAccounts: vi.fn().mockResolvedValue([account]),
      loadKhataApprovers,
    });
    chooseTender('KHATA');
    await screen.findByText(/Ledger balance/);
    const override = screen.getByLabelText('Owner or manager: authorize limit increase');
    fireEvent.click(override);
    await screen.findByRole('option', { name: 'Owner Ali (you)' });
    // Without a password transport the till offers only the PIN method.
    expect(
      screen.queryByLabelText('I am the only owner or manager: re-enter my password')
    ).not.toBeInTheDocument();
    fireEvent.click(override);
    fireEvent.click(override);
    await screen.findByText(/No manager or owner is available/);
    expect(screen.getByRole('link', { name: 'Set up your authenticator app' })).toHaveAttribute(
      'href',
      '/approval-authenticator-setup'
    );
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
  });
  it('allows an exact-limit charge and requests only the selected statement', async () => {
    const printKhataStatement = vi.fn().mockResolvedValue(undefined);
    const { props } = setup({
      balanceMinor: 500,
      loadKhataAccounts: vi.fn().mockResolvedValue([account]),
      printKhataStatement,
    });
    chooseTender('KHATA');
    await screen.findByText(/Ledger balance/);
    fireEvent.click(screen.getByRole('button', { name: 'Print Khata statement' }));
    await waitFor(() => expect(printKhataStatement).toHaveBeenCalledWith('family-a'));
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await screen.findByText('Payment recorded.');
    expect(props.onTender).toHaveBeenCalledWith(
      { type: 'KHATA', amountMinor: 500, familyAccountId: 'family-a', ownerOverride: false },
      { amount: '', cashReceived: '' }
    );
  });
});

it.each(['rejected', 'unknown'] as const)(
  'does not claim change for a %s payment',
  async (status) => {
    setup({
      balanceMinor: 5000,
      onTender: vi.fn().mockResolvedValue({ status, message: 'Not confirmed.' }),
    });
    fireEvent.change(screen.getByLabelText('Cash received'), { target: { value: '100.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await screen.findByText('Not confirmed.');
    expect(screen.queryByRole('region', { name: 'Change due' })).not.toBeInTheDocument();
  }
);
it('uses the receipt total for split payments without adding repeated acknowledgements', async () => {
  const { props, rerender } = setup({ balanceMinor: 5000 });
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '25.00' } });
  fireEvent.change(screen.getByLabelText('Cash received'), { target: { value: '50.00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
  await screen.findByText('Payment recorded.');
  expect(screen.getByRole('region', { name: 'Change due' })).toHaveTextContent('25.00');
  rerender(<CounterTenderPanel {...props} balanceMinor={2500} />);
  fireEvent.change(screen.getByLabelText('Cash received'), { target: { value: '50.00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
  await waitFor(() => expect(props.onTender).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('region', { name: 'Change due' })).toHaveTextContent('25.00');
  rerender(
    <CounterTenderPanel {...props} balanceMinor={0} state="settled" confirmedChangeMinor={5000} />
  );
  expect(screen.getByRole('region', { name: 'Change due' })).toHaveTextContent('50.00');
  rerender(
    <CounterTenderPanel {...props} balanceMinor={0} state="settled" confirmedChangeMinor={0} />
  );
  expect(screen.queryByRole('region', { name: 'Change due' })).not.toBeInTheDocument();
});
it('retains change after recovering an accepted cash payment without replaying it', async () => {
  const { props } = setup({
    state: 'stale',
    initialDraft: { type: 'CASH', amount: '50.00', cashReceived: '100.00' },
    onCheckOutcome: vi
      .fn()
      .mockResolvedValue({ status: 'accepted', message: 'Recovered.', changeMinor: 5000 }),
  });
  fireEvent.click(screen.getByRole('button', { name: 'Check payment outcome' }));
  await screen.findByText('Recovered.');
  expect(screen.getByRole('region', { name: 'Change due' })).toHaveTextContent('50.00');
  expect(props.onTender).not.toHaveBeenCalled();
});
it.each([0, null, 2500])(
  'uses saved tender change when recovering a blank amount with current balance %s',
  async (balanceMinor) => {
    const { props } = setup({
      state: 'stale',
      balanceMinor,
      initialDraft: { type: 'CASH', amount: '', cashReceived: '100.00' },
      onCheckOutcome: vi
        .fn()
        .mockResolvedValue({ status: 'accepted', message: 'Recovered.', changeMinor: 5000 }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Check payment outcome' }));
    await screen.findByText('Recovered.');
    expect(screen.getByRole('region', { name: 'Change due' })).toHaveTextContent('50.00');
    expect(screen.getByLabelText('Cash received')).toHaveValue('');
    expect(props.onTender).not.toHaveBeenCalled();
  }
);
it.each([0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  'withholds an invalid or zero confirmed change of %s',
  (confirmedChangeMinor) => {
    setup({ confirmedChangeMinor });
    expect(screen.queryByRole('region', { name: 'Change due' })).not.toBeInTheDocument();
  }
);

it('DEV-1046 preselects the linked payer when the bill has multiple eligible accounts', async () => {
  const common = { creditLimitMinor: 100000, balanceMinor: 0 };
  const loadKhataAccounts = vi.fn().mockResolvedValue([
    { ...common, id: 'other', displayName: 'Other family' },
    { ...common, id: 'linked', displayName: 'Linked payer', linkedPayer: true },
  ]);
  setup({ loadKhataAccounts });
  chooseTender('KHATA');
  expect(await screen.findByRole('option', { name: 'Linked payer' })).toHaveTextContent('Selected');
  expect(screen.getByRole('option', { name: 'Other family' })).not.toHaveTextContent('Selected');
  expect(screen.getByRole('combobox', { name: 'Family Khata account' })).toHaveFocus();
});

it('DEV-1046 searches by name, offers masked matches and selects with the keyboard without taking payment', async () => {
  const row = {
    id: 'eligible',
    displayName: 'Synthetic Family',
    maskedPhone: '•••• 9876',
    creditLimitMinor: 100000,
    balanceMinor: 250,
  };
  const loadKhataAccounts = vi.fn(async (term?: string) => (term === 'Syn' ? [row] : []));
  const { props } = setup({ loadKhataAccounts, signUpKhata: vi.fn() });
  chooseTender('KHATA');
  const input = screen.getByRole('combobox', { name: 'Family Khata account' });
  expect(input).toHaveFocus();
  fireEvent.change(input, { target: { value: 'Syn' } });
  const option = await screen.findByRole('option', { name: 'Synthetic Family' });
  expect(option).toHaveTextContent('•••• 9876');
  expect(option).toHaveTextContent('997.50');
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' });
  await screen.findByText(/Ledger balance/);
  expect(props.onTender).not.toHaveBeenCalled();
});

describe('#2397 Khata split payment', () => {
  const firstPage = Array.from({ length: 10 }, (_, i) => ({
    id: `family-${i}`,
    displayName: `Family ${i}`,
    linkedPayer: i === 0,
    balanceMinor: 0,
    creditLimitMinor: 50000,
  }));
  const family = {
    id: 'zafar',
    displayName: 'Zafar Family',
    balanceMinor: 5000,
    creditLimitMinor: 25000,
  };

  async function selectFamily(overrides: Partial<CounterTenderPanelProps> = {}) {
    const loadKhataAccounts = vi.fn(async (query?: string) =>
      [...firstPage, family].filter((row) => row.displayName.includes(query ?? '')).slice(0, 10)
    );
    const { props, rerender } = setup({
      khataCustomerId: 'member',
      loadKhataAccounts,
      ...overrides,
    });
    chooseTender('KHATA');
    await screen.findByRole('option', { name: 'Family 0' });
    const search = screen.getByRole('combobox', { name: 'Family Khata account' });
    fireEvent.change(search, { target: { value: 'Zafar' } });
    const option = await screen.findByRole('option', { name: 'Zafar Family' });
    expect(option).not.toHaveTextContent('Selected');
    fireEvent.click(option);
    const take = screen.getByRole('button', { name: 'Take payment' });
    return { props, rerender, search, take, loadKhataAccounts };
  }

  async function payPart(refresh: (query?: string) => Promise<KhataAccount[]>) {
    const { props, rerender, search, take, loadKhataAccounts } = await selectFamily();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '100' } });
    loadKhataAccounts.mockImplementationOnce(refresh);
    fireEvent.click(take);
    await screen.findByText('Payment recorded.');
    expect(props.onTender).toHaveBeenCalledExactlyOnceWith(
      { type: 'KHATA', amountMinor: 10000, familyAccountId: 'zafar', ownerOverride: false },
      { amount: '100', cashReceived: '' }
    );
    const recorded = { tenderId: 'credit-a', type: 'CREDIT', amountMinor: 10000 };
    rerender(<CounterTenderPanel {...props} balanceMinor={15000} tenders={[recorded]} />);
    await waitFor(() => expect(loadKhataAccounts).toHaveBeenCalledTimes(3));
    return { search, take, loadKhataAccounts };
  }

  it('refreshes the selected account beyond the first ten and checks the remainder against fresh credit', async () => {
    const { search, take, loadKhataAccounts } = await payPart(async (query) =>
      query === 'Zafar' ? [{ ...family, balanceMinor: 15000 }] : firstPage
    );
    expect(search).toHaveValue('Zafar');
    expect(loadKhataAccounts).toHaveBeenLastCalledWith('Zafar');
    expect(await screen.findByRole('option', { name: 'Zafar Family' })).toHaveTextContent(
      '100.00 available · Selected'
    );
    expect(screen.getByText(/Ledger balance/)).toHaveTextContent('150.00');
    expect(screen.getByText(/exceeds the family credit limit/)).toBeVisible();
    expect(take).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '100' } });
    expect(take).toBeEnabled();
  });

  it('requires fresh approval after switching to cash and changing the amount', async () => {
    const { props, take } = await selectFamily({ reauthenticateOwner: vi.fn() });
    const allow = () => screen.getByLabelText('Owner or manager: authorize limit increase');
    const reason = () => screen.getByLabelText('Reason for exceeding the limit');
    const mode = () => screen.getByLabelText(/re-enter my password/);
    const password = () => screen.getByLabelText('Your password (current account)');
    fireEvent.click(allow());
    fireEvent.change(reason(), { target: { value: 'Approved for this amount' } });
    fireEvent.click(mode());
    fireEvent.change(password(), { target: { value: 'test-only' } });
    expect(take).toBeEnabled();

    chooseTender('CASH');
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '230' } });
    chooseTender('KHATA');
    const option = await screen.findByRole('option', { name: 'Zafar Family' });
    expect(screen.getByLabelText('Amount')).toHaveValue('230');
    expect(take).toBeDisabled();
    expect(option).not.toHaveTextContent('Selected');
    fireEvent.click(option);
    expect(allow()).not.toBeChecked();
    fireEvent.click(allow());
    expect(reason()).toHaveValue('');
    expect(mode()).not.toBeChecked();
    fireEvent.click(mode());
    expect(password()).toHaveValue('');
    expect(take).toBeDisabled();
    expect(props.reauthenticateOwner).not.toHaveBeenCalled();
    expect(props.onTender).not.toHaveBeenCalled();
  });

  it.each(['check', 'discard'])(
    'refreshes credit when %s confirms an unknown split payment',
    async (route) => {
      const { props, rerender, take, loadKhataAccounts } = await selectFamily({
        onTender: vi.fn().mockResolvedValue({ status: 'unknown', message: 'Unconfirmed.' }),
      });
      fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '100' } });
      fireEvent.click(take);
      await screen.findByText('Unconfirmed.');
      const accepted = { status: 'accepted', message: 'Payment recorded.' };
      const onCheckOutcome = vi.fn().mockResolvedValue(accepted);
      const onDiscardAttempt = vi.fn().mockResolvedValue(accepted);
      rerender(
        <CounterTenderPanel
          {...props}
          onCheckOutcome={onCheckOutcome}
          onDiscardAttempt={onDiscardAttempt}
          loadDiscardApprovers={async () => [{ id: 'owner', name: 'Sana', self: false }]}
        />
      );
      expect(take).toBeDisabled();
      expect(loadKhataAccounts).toHaveBeenCalledTimes(2);
      loadKhataAccounts.mockResolvedValueOnce([{ ...family, balanceMinor: 15000 }]);
      if (route === 'check') {
        fireEvent.click(screen.getByRole('button', { name: 'Check payment outcome' }));
      } else {
        fireEvent.click(screen.getByRole('button', { name: 'Supervisor: discard this attempt' }));
        await screen.findByRole('option', { name: 'Sana' });
        fireEvent.change(screen.getByLabelText('Approving manager or owner'), {
          target: { value: 'owner' },
        });
        fireEvent.change(screen.getByLabelText('Authenticator code'), {
          target: { value: '246813' },
        });
        fireEvent.change(screen.getByLabelText('Reason'), {
          target: { value: 'Checking payment' },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Discard payment attempt' }));
      }
      await screen.findByText('Payment recorded.');
      rerender(<CounterTenderPanel {...props} balanceMinor={15000} />);
      expect(props.onTender).toHaveBeenCalledOnce();
      expect(route === 'check' ? onCheckOutcome : onDiscardAttempt).toHaveBeenCalledOnce();
      await waitFor(() => expect(screen.getByText(/Ledger balance/)).toHaveTextContent('150.00'));
      expect(loadKhataAccounts).toHaveBeenCalledTimes(3);
      expect(loadKhataAccounts).toHaveBeenLastCalledWith('Zafar');
      expect(screen.getByText(/exceeds the family credit limit/)).toBeVisible();
      expect(take).toBeDisabled();
    }
  );

  it('ignores an old ledger refresh after the cashier changes the search', async () => {
    let resolve!: (rows: KhataAccount[]) => void;
    const pending = new Promise<KhataAccount[]>((done) => {
      resolve = done;
    });
    const { search, take } = await payPart(() => pending);
    expect(take).toBeDisabled();
    expect(search).toBeEnabled();
    fireEvent.change(search, { target: { value: 'Family 2' } });
    const option = await screen.findByRole('option', { name: 'Family 2' });
    fireEvent.click(option);
    await act(async () => resolve([{ ...family, balanceMinor: 15000 }]));
    expect(option).toHaveTextContent('Selected');
    expect(screen.queryByRole('option', { name: 'Zafar Family' })).not.toBeInTheDocument();
    expect(take).toBeEnabled();
  });

  it('keeps payment recorded but blocks another charge if ledger access is revoked', async () => {
    const { take } = await payPart(vi.fn().mockRejectedValue({ data: { code: 'FORBIDDEN' } }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/access to Khata accounts/);
    expect(screen.getByText('Payment recorded.')).toBeVisible();
    expect(screen.queryByText(/Ledger balance/)).not.toBeInTheDocument();
    expect(take).toBeDisabled();
  });
});

it('#2397 carries only the latest unmatched Khata search into signup and resets consent', async () => {
  const loadKhataAccounts = vi.fn().mockResolvedValue([]);
  const searchKhataCustomers = vi.fn().mockResolvedValue([]);
  const signUpKhata = vi.fn();
  const { props } = setup({
    loadKhataAccounts,
    searchKhataCustomers,
    linkKhataCustomer: vi.fn(),
    signUpKhata,
  });
  chooseTender('KHATA');
  const search = screen.getByRole('combobox', { name: 'Family Khata account' });
  const consent = () =>
    screen.getByLabelText('Customer consents to a Khata account and loyalty record');
  const open = () => screen.getByRole('button', { name: 'Open Khata account' });
  async function followMiss(term: string) {
    fireEvent.change(search, { target: { value: term } });
    expect(await screen.findByText(`No account found for '${term}'.`)).toBeVisible();
    expect(loadKhataAccounts).toHaveBeenLastCalledWith(term);
    fireEvent.click(screen.getByRole('button', { name: 'Sign this customer up' }));
    expect(screen.getByLabelText('Customer name')).toHaveFocus();
  }

  await followMiss('Ayesha Khan');
  expect(searchKhataCustomers).toHaveBeenLastCalledWith('Ayesha Khan');
  expect(screen.getByLabelText('Customer name')).toHaveValue('Ayesha Khan');
  expect(screen.getByLabelText('Phone')).toHaveValue('');
  fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '0300 1234567' } });
  fireEvent.click(consent());
  expect(open()).toBeEnabled();

  await followMiss('(0321) 5551234');
  expect(searchKhataCustomers).toHaveBeenLastCalledWith('3215551234');
  expect(search).toHaveValue('(0321) 5551234');
  expect(screen.getByLabelText('Phone')).toHaveValue('0321 5551234');
  expect(screen.getByLabelText('Customer name')).toHaveValue('');
  expect(consent()).not.toBeChecked();
  expect(open()).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
  expect(signUpKhata).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'New customer' } });
  expect(open()).toBeDisabled();
  fireEvent.click(consent());
  expect(open()).toBeEnabled();
  expect(signUpKhata).not.toHaveBeenCalled();
  expect(props.onTender).not.toHaveBeenCalled();
});

it('#2397 uses the full subscriber suffix for local and international phone searches', async () => {
  const searchKhataCustomers = vi
    .fn()
    .mockResolvedValue([{ patientId: 'patient-a', displayName: 'Ayesha', phone: '********4567' }]);
  setup({
    loadKhataAccounts: vi.fn().mockResolvedValue([]),
    searchKhataCustomers,
    linkKhataCustomer: vi.fn(),
    signUpKhata: vi.fn(),
  });
  chooseTender('KHATA');
  const field = screen.getByRole('combobox', { name: 'Family Khata account' });
  for (const value of ['03001234567', '+92 300 1234567', '0092 300 1234567']) {
    fireEvent.change(field, { target: { value } });
    expect(await screen.findByRole('option', { name: 'Ayesha' })).toHaveTextContent('•••• 4567');
    expect(searchKhataCustomers).toHaveBeenLastCalledWith('3001234567');
    expect(field).toHaveValue(value);
  }
  expect(searchKhataCustomers).toHaveBeenCalledTimes(3);
});

describe('#2397 Khata phone retry', () => {
  const retry = { name: 'Search by last 4 digits' };
  const search = () => screen.getByRole('combobox', { name: 'Family Khata account' });
  const change = (value: string) => fireEvent.change(search(), { target: { value } });

  it('checks account access again and requires a choice before linking a masked walk-in', async () => {
    const patient = { patientId: 'a', displayName: 'Ayesha', phone: '*******4567' };
    const loadKhataAccounts = vi.fn().mockResolvedValue([]);
    const searchKhataCustomers = vi.fn(async (query: string) =>
      query === '4567' ? [patient] : []
    );
    const { props } = setup({
      loadKhataAccounts,
      searchKhataCustomers,
      linkKhataCustomer: vi.fn().mockRejectedValue(new Error('LOYALTY_CONSENT_REQUIRED')),
      signUpKhata: vi.fn(),
    });
    chooseTender('KHATA');
    change('+92 (300) 123-4567');
    const button = await screen.findByRole('button', retry);
    expect(searchKhataCustomers).toHaveBeenCalledExactlyOnceWith('3001234567');
    expect(loadKhataAccounts).toHaveBeenLastCalledWith('+92 (300) 123-4567');
    button.focus();
    fireEvent.click(button);
    expect(search()).toHaveFocus();
    expect(search()).toHaveValue('4567');
    expect(screen.queryByRole('button', retry)).not.toBeInTheDocument();
    expect(await screen.findByRole('option', { name: 'Ayesha' })).toHaveTextContent('•••• 4567');
    expect(loadKhataAccounts).toHaveBeenLastCalledWith('4567');
    expect(searchKhataCustomers).toHaveBeenLastCalledWith('4567');
    const link = screen.getByRole('button', { name: 'Link customer' });
    expect(link).toBeDisabled();
    fireEvent.keyDown(search(), { key: 'ArrowDown' });
    fireEvent.keyDown(search(), { key: 'Enter' });
    expect(link).toBeEnabled();
    expect(props.linkKhataCustomer).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(await screen.findByText(/needs to give loyalty consent/)).toBeVisible();
    expect(screen.queryByRole('button', retry)).not.toBeInTheDocument();
    expect(props.linkKhataCustomer).toHaveBeenCalledExactlyOnceWith(patient);
    expect(props.signUpKhata).not.toHaveBeenCalled();
    expect(props.onTender).not.toHaveBeenCalled();
  });

  it('never preselects even a single linked account or carries approval to it', async () => {
    const account = {
      id: 'a',
      displayName: 'Family A',
      linkedPayer: true,
      balanceMinor: 0,
      creditLimitMinor: 0,
    };
    const { props } = setup({
      khataCustomerId: 'linked',
      loadKhataAccounts: vi.fn(async (query?: string) =>
        !query || query === '4567' ? [account] : []
      ),
      reauthenticateOwner: vi.fn(),
    });
    chooseTender('KHATA');
    const allow = () => screen.getByLabelText('Owner or manager: authorize limit increase');
    const passwordMode = () => screen.getByLabelText(/re-enter my password/);
    const password = () => screen.getByLabelText('Your password (current account)');
    await screen.findByText(/Ledger balance/);
    fireEvent.click(allow());
    fireEvent.click(passwordMode());
    fireEvent.change(password(), { target: { value: 'test-only' } });
    change('0300-1234567');
    fireEvent.click(await screen.findByRole('button', retry));
    const option = await screen.findByRole('option', { name: 'Family A' });
    expect(option).not.toHaveTextContent('Selected');
    expect(screen.queryByText(/Ledger balance/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
    fireEvent.click(option);
    expect(allow()).not.toBeChecked();
    fireEvent.click(allow());
    expect(passwordMode()).not.toBeChecked();
    fireEvent.click(passwordMode());
    expect(password()).toHaveValue('');
    expect(props.reauthenticateOwner).not.toHaveBeenCalled();
    expect(props.onTender).not.toHaveBeenCalled();
  });

  it('clears approval credentials but keeps the amount when switching between suffix matches', async () => {
    const accounts = ['A', 'B'].map((id) => ({
      id,
      displayName: 'Family ' + id,
      balanceMinor: 0,
      creditLimitMinor: 0,
    }));
    const { props } = setup({
      khataCustomerId: 'linked',
      loadKhataAccounts: vi.fn(async (query?: string) => (query === '4567' ? accounts : [])),
      loadKhataApprovers: vi.fn().mockResolvedValue([{ id: 'manager', name: 'Sana', self: false }]),
      reauthenticateOwner: vi.fn(),
    });
    chooseTender('KHATA');
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '125.50' } });
    change('03001234567');
    fireEvent.click(await screen.findByRole('button', retry));
    const allow = () => screen.getByLabelText('Owner or manager: authorize limit increase');
    const reason = () => screen.getByLabelText('Reason for exceeding the limit');
    const passwordMode = () => screen.getByLabelText(/re-enter my password/);
    const password = () => screen.getByLabelText('Your password (current account)');
    const totp = () => screen.getByLabelText('Authentication or recovery code (if enabled)');
    const pin = () => screen.getByLabelText('Authenticator code');
    const manager = () => screen.getByLabelText('Approving manager or owner');
    const pay = screen.getByRole('button', { name: 'Take payment' });
    fireEvent.click(await screen.findByRole('option', { name: 'Family A' }));
    fireEvent.click(allow());
    await screen.findByRole('option', { name: 'Sana' });
    fireEvent.change(reason(), { target: { value: 'Paying tomorrow' } });
    fireEvent.change(manager(), { target: { value: 'manager' } });
    fireEvent.change(pin(), { target: { value: '246813' } });
    fireEvent.click(passwordMode());
    fireEvent.change(password(), { target: { value: 'test-only' } });
    fireEvent.change(totp(), { target: { value: '123456' } });
    expect(pay).toBeEnabled();
    fireEvent.click(screen.getByRole('option', { name: 'Family B' }));
    expect(screen.getByLabelText('Amount')).toHaveValue('125.50');
    expect(allow()).not.toBeChecked();
    fireEvent.click(allow());
    expect(pay).toBeDisabled();
    expect(reason()).toHaveValue('');
    expect(passwordMode()).not.toBeChecked();
    await screen.findByRole('option', { name: 'Sana' });
    expect(manager()).toHaveValue('');
    expect(pin()).toHaveValue('');
    fireEvent.click(passwordMode());
    expect(password()).toHaveValue('');
    expect(totp()).toHaveValue('');
    expect(props.onTender).not.toHaveBeenCalled();
  });

  it('keeps the original signup phone on a second miss until the next edit, with fresh consent', async () => {
    const { props, rerender } = setup({
      loadKhataAccounts: vi.fn().mockResolvedValue([]),
      signUpKhata: vi.fn(),
    });
    chooseTender('KHATA');
    change('0092 (300) 123-4567');
    const consent = () => screen.getByLabelText(/Customer consents/);
    await screen.findByRole('button', retry);
    rerender(<CounterTenderPanel {...props} blocked />);
    expect(screen.queryByRole('button', retry)).not.toBeInTheDocument();
    rerender(
      <CounterTenderPanel
        {...props}
        recoveryOutcome={{ status: 'unknown', message: 'Check payment.' }}
      />
    );
    expect(screen.queryByRole('button', retry)).not.toBeInTheDocument();
    rerender(<CounterTenderPanel {...props} />);
    fireEvent.click(consent());
    fireEvent.click(screen.getByRole('button', retry));
    expect(await screen.findByText("No account found for '4567'.")).toBeVisible();
    expect(screen.queryByRole('button', retry)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign this customer up' }));
    expect(screen.getByLabelText('Customer name')).toHaveFocus();
    expect(screen.getByLabelText('Phone')).toHaveValue('0092 300 123-4567');
    expect(consent()).not.toBeChecked();
    change('0300-12');
    expect(await screen.findByLabelText('Phone')).toHaveValue('0300-12');
    expect(screen.queryByRole('button', retry)).not.toBeInTheDocument();
    expect(props.signUpKhata).not.toHaveBeenCalled();
    expect(props.onTender).not.toHaveBeenCalled();
  });

  it('discards late suffix results when the bill switches to a different payer', async () => {
    let finish!: (rows: { patientId: string; displayName: string; phone: null }[]) => void;
    const searchKhataCustomers = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        })
      );
    const { props, rerender } = setup({
      loadKhataAccounts: vi.fn().mockResolvedValue([]),
      searchKhataCustomers,
      linkKhataCustomer: vi.fn(),
      signUpKhata: vi.fn(),
    });
    chooseTender('KHATA');
    change('300 123-4567');
    expect(screen.queryByRole('button', retry)).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', retry));
    await waitFor(() => expect(searchKhataCustomers).toHaveBeenCalledWith('4567'));
    rerender(
      <CounterTenderPanel {...props} khataCustomerId="other" searchKhataCustomers={undefined} />
    );
    await act(async () => finish([{ patientId: 'old', displayName: 'Old match', phone: null }]));
    expect(search()).toHaveValue('');
    expect(await screen.findByLabelText('Phone')).toHaveValue('');
    expect(screen.queryByRole('option', { name: 'Old match' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', retry)).not.toBeInTheDocument();
    expect(props.linkKhataCustomer).not.toHaveBeenCalled();
  });

  it('does not mistake an access denial for a miss when an earlier statement finishes', async () => {
    let finish!: () => void;
    const statement = new Promise<void>((resolve) => {
      finish = resolve;
    });
    setup({
      loadKhataAccounts: vi
        .fn()
        .mockResolvedValueOnce([
          { id: 'a', displayName: 'Family A', creditLimitMinor: 30000, balanceMinor: 0 },
        ])
        .mockRejectedValue({ data: { code: 'FORBIDDEN' } }),
      printKhataStatement: () => statement,
      signUpKhata: vi.fn(),
    });
    chooseTender('KHATA');
    await screen.findByText(/Ledger balance/);
    fireEvent.click(screen.getByRole('button', { name: 'Print Khata statement' }));
    change('03001234567');
    expect(await screen.findByRole('alert')).toHaveTextContent(/access to Khata accounts/);
    await act(async () => finish());
    expect(screen.queryByRole('button', retry)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Phone')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/access to Khata accounts/);
  });

  it('excludes other numbers, names, and denied lookups', async () => {
    const searchKhataCustomers = vi.fn().mockResolvedValue([]);
    setup({
      loadKhataAccounts: vi.fn().mockResolvedValue([]),
      searchKhataCustomers,
      linkKhataCustomer: vi.fn(),
      signUpKhata: vi.fn(),
    });
    chooseTender('KHATA');
    for (const term of ['042-1234567', 'Ayesha 0300 1234567', '+44 300 1234567', '03+001234567']) {
      change(term);
      await screen.findByText(`No account found for '${term}'.`);
      expect(screen.queryByRole('button', retry)).not.toBeInTheDocument();
    }
    searchKhataCustomers.mockRejectedValueOnce({ data: { code: 'FORBIDDEN' } });
    change('03001234567');
    expect(await screen.findByRole('alert')).toHaveTextContent(/access to customer search/);
    expect(screen.queryByRole('button', retry)).not.toBeInTheDocument();
  });
});

it('#2397 clears the previous choice and consent when a different payer is linked', async () => {
  const loadKhataAccounts = vi.fn().mockResolvedValue([]);
  const { props, rerender } = setup({
    loadKhataAccounts,
    searchKhataCustomers: vi
      .fn()
      .mockResolvedValue([{ patientId: 'a', displayName: 'Ayesha', phone: null }]),
    linkKhataCustomer: vi.fn().mockResolvedValue('customer-a'),
    signUpKhata: vi.fn(),
  });
  chooseTender('KHATA');
  const field = screen.getByRole('combobox', { name: 'Family Khata account' });
  fireEvent.change(field, { target: { value: 'Aye' } });
  fireEvent.click(await screen.findByRole('option', { name: 'Ayesha' }));
  fireEvent.click(screen.getByRole('button', { name: 'Link customer' }));
  await waitFor(() => expect(field).toHaveValue(''));
  const linked = { ...props, searchKhataCustomers: undefined, linkKhataCustomer: undefined };
  rerender(<CounterTenderPanel {...linked} khataCustomerId="customer-a" />);
  expect(await screen.findByText('Payer: Ayesha')).toBeVisible();
  fireEvent.click(screen.getByLabelText(/Customer consents/));
  loadKhataAccounts.mockClear();
  rerender(
    <CounterTenderPanel
      {...linked}
      khataCustomerId="customer-b"
      khataSignupPatient={{ patientId: 'b', displayName: 'Bilal' }}
    />
  );
  expect(await screen.findByText('Payer: Bilal')).toBeVisible();
  expect(screen.getByLabelText(/Customer consents/)).not.toBeChecked();
  expect(screen.queryByText('Payer: Ayesha')).not.toBeInTheDocument();
  expect(loadKhataAccounts).toHaveBeenCalledWith(undefined);
});

it('#2397 ignores late matches and never treats a denied customer lookup as a miss', async () => {
  const customer = { patientId: 'patient-a', displayName: 'Old match', phone: '*******4567' };
  let finish!: (rows: (typeof customer)[]) => void;
  const searchKhataCustomers = vi
    .fn()
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    )
    .mockRejectedValueOnce({ data: { code: 'FORBIDDEN' } });
  const { props } = setup({
    loadKhataAccounts: vi.fn().mockResolvedValue([]),
    searchKhataCustomers,
    linkKhataCustomer: vi.fn(),
    signUpKhata: vi.fn(),
  });
  chooseTender('KHATA');
  const field = screen.getByRole('combobox', { name: 'Family Khata account' });
  fireEvent.change(field, { target: { value: '4567' } });
  await waitFor(() => expect(searchKhataCustomers).toHaveBeenCalledWith('4567'));
  expect(screen.queryByText(/No account found/)).not.toBeInTheDocument();
  fireEvent.change(field, { target: { value: 'Ayesha' } });
  expect(await screen.findByRole('alert')).toHaveTextContent(/access to customer search/);
  await act(async () => finish([customer]));
  expect(screen.queryByRole('option', { name: customer.displayName })).not.toBeInTheDocument();
  expect(screen.queryByText(/No account found/)).not.toBeInTheDocument();
  expect(screen.queryByLabelText('Customer name')).not.toBeInTheDocument();
  expect(props.linkKhataCustomer).not.toHaveBeenCalled();
  expect(props.signUpKhata).not.toHaveBeenCalled();
});

it('#2397 requires a fresh choice after editing and preserves the search if linking fails', async () => {
  const customer = { patientId: 'patient-a', displayName: 'Ayesha', phone: '*******4567' };
  const searchKhataCustomers = vi.fn().mockResolvedValue([customer]);
  const { props } = setup({
    loadKhataAccounts: vi.fn().mockResolvedValue([]),
    searchKhataCustomers,
    linkKhataCustomer: vi.fn().mockRejectedValue(new Error('Consent is required.')),
    signUpKhata: vi.fn(),
  });
  chooseTender('KHATA');
  const field = screen.getByRole('combobox', { name: 'Family Khata account' });
  fireEvent.change(field, { target: { value: 'A' } });
  expect(await screen.findByText(/at least 2/i)).toBeVisible();
  expect(searchKhataCustomers).not.toHaveBeenCalled();
  for (const value of ['Aye', '4567']) {
    fireEvent.change(field, { target: { value } });
    const link = await screen.findByRole('button', { name: 'Link customer' });
    expect(link).toBeDisabled();
    fireEvent.click(screen.getByRole('option', { name: customer.displayName }));
    expect(link).toBeEnabled();
  }
  fireEvent.click(screen.getByRole('button', { name: 'Link customer' }));
  expect(await screen.findByText('Consent is required.')).toBeVisible();
  expect(field).toHaveValue('4567');
  expect(screen.queryByText(/No account found/)).not.toBeInTheDocument();
  expect(props.linkKhataCustomer).toHaveBeenCalledExactlyOnceWith(customer);
  expect(props.signUpKhata).not.toHaveBeenCalled();
  expect(props.onTender).not.toHaveBeenCalled();
});

describe('DEV-716 inline Khata signup', () => {
  it.each(['loading', 'stale', 'error'] as const)(
    'keeps signup available without allowing a tender during %s',
    async (state) => {
      const signUpKhata = vi.fn().mockResolvedValue(undefined);
      const { props } = setup({
        state,
        disabled: true,
        balanceMinor: null,
        allowKhataSignupDuringCheck: true,
        signUpKhata,
        loadKhataAccounts: vi.fn().mockResolvedValue([]),
        khataSignupPatient: { patientId: 'patient-a', displayName: 'Bilal' },
      });
      expect(tenderButton('CARD')).toBeDisabled();
      expect(tenderButton('CARD')).toHaveAccessibleDescription(/Locked .*bill balance/);
      expect(tenderButton('KHATA')).toBeEnabled();
      expect(tenderButton('KHATA')).not.toHaveAccessibleDescription();
      expect(screen.getByText('You can still select Khata to open an account.')).toBeVisible();
      chooseTender('KHATA');
      await screen.findByText('Payer: Bilal');
      fireEvent.click(
        screen.getByLabelText('Customer consents to a Khata account and loyalty record')
      );
      fireEvent.click(screen.getByRole('button', { name: 'Open Khata account' }));
      await waitFor(() => expect(signUpKhata).toHaveBeenCalledTimes(1));
      expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
      expect(props.onTender).not.toHaveBeenCalled();
    }
  );
  it('signs up a new customer with name, phone and consent, then reloads accounts', async () => {
    const account = {
      id: 'family-new',
      displayName: 'Ayesha',
      creditLimitMinor: 0,
      balanceMinor: 0,
    };
    const loadKhataAccounts = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([account]);
    const signUpKhata = vi.fn().mockResolvedValue(undefined);
    setup({ loadKhataAccounts, signUpKhata });
    chooseTender('KHATA');
    const open = await screen.findByRole('button', { name: 'Open Khata account' });
    expect(screen.getByText(/The credit limit starts at/)).toHaveTextContent('0.00');

    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: ' Ayesha ' } });
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '0300 1234567' } });
    expect(open).toBeDisabled();
    fireEvent.click(
      screen.getByLabelText('Customer consents to a Khata account and loyalty record')
    );
    expect(open).toBeEnabled();
    fireEvent.click(open);

    await waitFor(() =>
      expect(signUpKhata).toHaveBeenCalledExactlyOnceWith({
        displayName: 'Ayesha',
        phone: '0300 1234567',
        consentGranted: true,
      })
    );
    await waitFor(() => expect(loadKhataAccounts).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('option', { name: 'Ayesha' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open Khata account' })).not.toBeInTheDocument();
  });

  it('offers the selected counter patient as payer without re-asking name and phone', async () => {
    const signUpKhata = vi.fn().mockResolvedValue(undefined);
    setup({
      loadKhataAccounts: vi.fn().mockResolvedValue([]),
      signUpKhata,
      khataSignupPatient: { patientId: 'patient-a', displayName: 'Bilal' },
    });
    chooseTender('KHATA');
    await screen.findByText('Payer: Bilal');
    expect(screen.queryByLabelText('Phone')).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByLabelText('Customer consents to a Khata account and loyalty record')
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open Khata account' }));
    await waitFor(() =>
      expect(signUpKhata).toHaveBeenCalledExactlyOnceWith({
        patientId: 'patient-a',
        displayName: 'Bilal',
        consentGranted: true,
      })
    );
  });

  it('shows a failure and keeps the form when signup is refused', async () => {
    const signUpKhata = vi
      .fn()
      .mockRejectedValue(new Error('This bill is no longer open for payment.'));
    setup({
      loadKhataAccounts: vi.fn().mockResolvedValue([]),
      signUpKhata,
      khataSignupPatient: { patientId: 'patient-a', displayName: 'Bilal' },
    });
    chooseTender('KHATA');
    await screen.findByText('Payer: Bilal');
    fireEvent.click(
      screen.getByLabelText('Customer consents to a Khata account and loyalty record')
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open Khata account' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This bill is no longer open for payment.'
    );
    expect(screen.getByRole('button', { name: 'Open Khata account' })).toBeInTheDocument();
  });

  it('clears the consent tick when the payer changes', async () => {
    const props = {
      loadKhataAccounts: vi.fn().mockResolvedValue([]),
      signUpKhata: vi.fn().mockResolvedValue(undefined),
    };
    const { rerender, props: all } = setup({
      ...props,
      khataSignupPatient: { patientId: 'patient-a', displayName: 'Bilal' },
    });
    chooseTender('KHATA');
    await screen.findByText('Payer: Bilal');
    const consent = () =>
      screen.getByLabelText('Customer consents to a Khata account and loyalty record');
    fireEvent.click(consent());
    expect(consent()).toBeChecked();
    rerender(
      <CounterTenderPanel
        {...all}
        khataSignupPatient={{ patientId: 'patient-b', displayName: 'Sana' }}
      />
    );
    await screen.findByText('Payer: Sana');
    expect(consent()).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Open Khata account' })).toBeDisabled();
  });
});

describe('#708 Sindh cash memo buyer name', () => {
  it('validates the buyer before entering payment recovery and allows correction', async () => {
    const { props } = setup({ cashMemo: true });
    const buyer = screen.getByLabelText('Buyer name (cash memo, optional)');
    fireEvent.change(buyer, { target: { value: '<invalid>' } });
    expect(buyer).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
    expect(props.onTender).not.toHaveBeenCalled();
    fireEvent.change(buyer, { target: { value: 'Synthetic Buyer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledWith(
        { type: 'CASH', amountMinor: 25000, buyerName: 'Synthetic Buyer' },
        { amount: '', cashReceived: '' }
      )
    );
  });

  it('offers no buyer field outside Sindh and sends no buyer name', async () => {
    const { props } = setup({
      khataSignupPatient: { patientId: 'patient-a', displayName: 'Bilal' },
    });
    expect(screen.queryByLabelText('Buyer name (cash memo, optional)')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledWith(
        { type: 'CASH', amountMinor: 25000 },
        { amount: '', cashReceived: '' }
      )
    );
  });

  it('fills the buyer from the selected patient and sends the typed name at tender', async () => {
    const { props } = setup({
      cashMemo: true,
      khataSignupPatient: { patientId: 'patient-a', displayName: 'Bilal Ahmed' },
    });
    const buyer = screen.getByLabelText('Buyer name (cash memo, optional)');
    expect(buyer).toHaveValue('Bilal Ahmed');
    fireEvent.change(buyer, { target: { value: '  Ayesha Khan ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledWith(
        { type: 'CASH', amountMinor: 25000, buyerName: 'Ayesha Khan' },
        { amount: '', cashReceived: '' }
      )
    );
  });

  it('preserves the full 200-character name accepted by patient creation', async () => {
    const longName = `${'A'.repeat(99)}BC${'D'.repeat(99)}`;
    const { props } = setup({
      cashMemo: true,
      khataSignupPatient: { patientId: 'patient-a', displayName: longName },
    });
    expect(screen.getByLabelText('Buyer name (cash memo, optional)')).toHaveValue(longName);
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledWith(
        { type: 'CASH', amountMinor: 25000, buyerName: longName },
        { amount: '', cashReceived: '' }
      )
    );
  });

  it('lets a walk-in pay without a buyer name', async () => {
    const { props } = setup({ cashMemo: true });
    expect(screen.getByLabelText('Buyer name (cash memo, optional)')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledWith(
        { type: 'CASH', amountMinor: 25000 },
        { amount: '', cashReceived: '' }
      )
    );
  });
});

describe('#722 split tender rows', () => {
  it('takes Rs 600 cash, then offers the Rs 400 remainder to a Khata account within its limit', async () => {
    const loadKhataAccounts = vi
      .fn()
      .mockResolvedValue([
        { id: 'family-a', displayName: 'Family A', balanceMinor: 0, creditLimitMinor: 40000 },
      ]);
    const { props, rerender } = setup({ balanceMinor: 100000, loadKhataAccounts });
    expect(screen.queryByLabelText('Recorded payments')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '600' } });
    expect(screen.getByText(/Remaining after this payment/)).toHaveTextContent('400.00');
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await screen.findByText('Payment recorded.');
    expect(props.onTender).toHaveBeenNthCalledWith(
      1,
      { type: 'CASH', amountMinor: 60000 },
      { amount: '600', cashReceived: '' }
    );

    const cash = { tenderId: 'cash-a', type: 'CASH', amountMinor: 60000 };
    rerender(<CounterTenderPanel {...props} balanceMinor={40000} tenders={[cash]} />);
    const rows = within(screen.getByRole('list', { name: 'Recorded payments' }));
    expect(rows.getByRole('listitem')).toHaveTextContent(/1\. Cash · Recorded\s*600\.00/);
    chooseTender('KHATA');
    await screen.findByText(/Ledger balance/);
    // The limit is checked against this row's remainder, not the whole bill.
    expect(screen.queryByText(/exceeds the family credit limit/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '300' } });
    expect(screen.getByText(/Payment 2\. Remaining after this/)).toHaveTextContent('100.00');
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '' } });
    expect(screen.queryByText(/Remaining after this payment/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await waitFor(() => expect(props.onTender).toHaveBeenCalledTimes(2));
    expect(props.onTender).toHaveBeenLastCalledWith(
      { type: 'KHATA', amountMinor: 40000, familyAccountId: 'family-a', ownerOverride: false },
      { amount: '', cashReceived: '' }
    );

    rerender(
      <CounterTenderPanel
        {...props}
        state="settled"
        balanceMinor={0}
        tenders={[cash, { tenderId: 'credit-a', type: 'CREDIT', amountMinor: 40000 }]}
      />
    );
    expect(screen.getByText('Settled')).toBeInTheDocument();
    const settled = within(screen.getByRole('list', { name: 'Recorded payments' }));
    expect(settled.getAllByRole('listitem').map((row) => row.textContent)).toEqual([
      '1. Cash · Recorded600.00',
      '2. Khata · Recorded400.00',
    ]);
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
  });

  it('blocks a Khata remainder over the account limit without an owner override', async () => {
    const { props } = setup({
      balanceMinor: 40000,
      tenders: [{ tenderId: 'cash-a', type: 'CASH', amountMinor: 60000 }],
      loadKhataAccounts: vi
        .fn()
        .mockResolvedValue([
          { id: 'family-a', displayName: 'Family A', balanceMinor: 1, creditLimitMinor: 40000 },
        ]),
    });
    chooseTender('KHATA');
    await screen.findByText(/exceeds the family credit limit/);
    expect(screen.getByRole('button', { name: 'Take payment' })).toBeDisabled();
    expect(props.onTender).not.toHaveBeenCalled();
  });
});

describe('DEV-499 tender speed', () => {
  it('prefills exact cash and takes it with Enter on the panel F9 focuses', async () => {
    const { props } = setup();
    const cash = screen.getByLabelText('Cash received');
    expect(cash).toHaveValue('250.00');
    expect(screen.getByText('Change').parentElement).toHaveTextContent('0.00');
    // A split amount moves the prefill with it until the cashier types cash.
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '125.50' } });
    expect(cash).toHaveValue('125.50');
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '' } });
    const panel = cash.closest('[tabindex="-1"]') as HTMLElement;
    panel.focus();
    fireEvent.keyDown(panel, { key: 'Enter' });
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledExactlyOnceWith(
        { type: 'CASH', amountMinor: 25000 },
        { amount: '', cashReceived: '' }
      )
    );
  });

  it('requires a cash figure after the cashier clears the prefill', async () => {
    const { props } = setup();
    const cash = screen.getByLabelText('Cash received');
    const take = screen.getByRole('button', { name: 'Take payment' });
    fireEvent.change(cash, { target: { value: '' } });
    expect(cash).toHaveAttribute('aria-invalid', 'true');
    expect(cash).toHaveAccessibleDescription(/Enter the cash received or choose Exact/);
    expect(screen.getByText('Enter the cash received or choose Exact.')).toBeVisible();
    expect(take).toBeDisabled();
    expect(take).toHaveAccessibleDescription(/Enter the cash received or choose Exact/);
    fireEvent.keyDown(cash, { key: 'Enter' });
    fireEvent.keyDown(cash.closest('[tabindex="-1"]')!, { key: 'Enter' });
    fireEvent.click(take);
    expect(props.onTender).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Exact' }));
    expect(cash).toHaveValue('250.00');
    expect(take).toBeEnabled();
    fireEvent.click(take);
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledExactlyOnceWith(
        { type: 'CASH', amountMinor: 25000, cashReceivedMinor: 25000 },
        { amount: '', cashReceived: '250.00' }
      )
    );
  });

  it('keeps a cleared cash figure specific to an editable, valid cash split', async () => {
    const { props, rerender } = setup();
    const amount = screen.getByLabelText('Amount');
    const take = screen.getByRole('button', { name: 'Take payment' });
    const reminder = 'Enter the cash received or choose Exact.';
    fireEvent.change(amount, { target: { value: '125.50' } });
    fireEvent.change(screen.getByLabelText('Cash received'), { target: { value: '   ' } });
    expect(screen.getByText(reminder)).toBeVisible();
    expect(take).toBeDisabled();
    fireEvent.change(amount, { target: { value: '0' } });
    expect(screen.queryByText(reminder)).not.toBeInTheDocument();
    fireEvent.change(amount, { target: { value: '125.50' } });
    rerender(<CounterTenderPanel {...props} disabled />);
    expect(screen.queryByText(reminder)).not.toBeInTheDocument();
    rerender(<CounterTenderPanel {...props} />);
    chooseTender('BANK_TRANSFER');
    expect(screen.queryByText(reminder)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Transfer reference'), {
      target: { value: 'BANK-001' },
    });
    expect(take).toBeEnabled();
    chooseTender('CASH');
    expect(take).toBeDisabled();
    const cash = screen.getByLabelText('Cash received');
    fireEvent.change(cash, { target: { value: '150.00' } });
    expect(screen.queryByText(reminder)).not.toBeInTheDocument();
    fireEvent.keyDown(cash, { key: 'Enter' });
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledExactlyOnceWith(
        { type: 'CASH', amountMinor: 12550, cashReceivedMinor: 15000 },
        { amount: '125.50', cashReceived: '150.00' }
      )
    );
  });

  it('sets Cash received from quick-cash buttons and shows the change', async () => {
    const { props } = setup({ balanceMinor: 70000 });
    const quick = within(screen.getByRole('group', { name: 'Quick cash' }));
    expect(quick.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Exact',
      '500',
      '1000',
      '5000',
    ]);
    // A note smaller than the amount due cannot pay it.
    expect(quick.getByRole('button', { name: '500' })).toBeDisabled();
    fireEvent.click(quick.getByRole('button', { name: '1000' }));
    expect(screen.getByLabelText('Cash received')).toHaveValue('1000.00');
    expect(screen.getByText('Change').parentElement).toHaveTextContent('300.00');
    fireEvent.click(quick.getByRole('button', { name: '5000' }));
    expect(screen.getByText('Change').parentElement).toHaveTextContent('4300.00');
    fireEvent.click(quick.getByRole('button', { name: 'Exact' }));
    expect(screen.getByLabelText('Cash received')).toHaveValue('700.00');
    fireEvent.click(quick.getByRole('button', { name: '1000' }));
    fireEvent.keyDown(screen.getByLabelText('Cash received'), { key: 'Enter' });
    await waitFor(() =>
      expect(props.onTender).toHaveBeenCalledExactlyOnceWith(
        { type: 'CASH', amountMinor: 70000, cashReceivedMinor: 100000 },
        { amount: '', cashReceived: '1000.00' }
      )
    );
  });

  it('does not prefill or offer quick cash on a locked bill, and Enter on a button does not pay', () => {
    const { props } = setup({ disabled: true });
    expect(screen.getByLabelText('Cash received')).toHaveValue('');
    for (const button of within(screen.getByRole('group', { name: 'Quick cash' })).getAllByRole(
      'button'
    ))
      expect(button).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText('Cash received'), { key: 'Enter' });
    expect(props.onTender).not.toHaveBeenCalled();
  });

  it('keeps Enter on a tender button for the button, not for payment', () => {
    const { props } = setup();
    fireEvent.keyDown(tenderButton('CARD'), { key: 'Enter' });
    expect(props.onTender).not.toHaveBeenCalled();
  });

  it('never offers legacy Credit, and names each wallet provider on its own button', () => {
    setup({
      manualSettings: {
        RAAST: { destination: '', allowReferenceSkip: false },
        JAZZCASH: { destination: '', allowReferenceSkip: false },
        EASYPAISA: { destination: '', allowReferenceSkip: false },
      },
    });
    expect(tenderButtons().map((button) => button.textContent)).toEqual([
      'Cash',
      'Card',
      'Bank transfer',
      'Khata',
      'JazzCash',
      'Easypaisa',
      'Raast',
    ]);
    expect(screen.queryByText(/Credit/)).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it.each(['RAAST', 'JAZZCASH', 'EASYPAISA'])(
    'takes %s in three steps: provider, transaction ID, Enter',
    async (type) => {
      const { props } = setup({
        manualSettings: { [type]: { destination: 'Till 123', allowReferenceSkip: false } },
        khataSignupPatient: { patientId: 'patient-a', displayName: 'Ayesha Khan' },
      });
      chooseTender(type);
      const reference = screen.getByLabelText('Transaction ID (last 4–6 digits)');
      expect(reference).toHaveFocus();
      expect(screen.getByLabelText('Payer’s name')).toHaveValue('Ayesha Khan');
      fireEvent.change(reference, { target: { value: '1234' } });
      fireEvent.keyDown(reference, { key: 'Enter' });
      await waitFor(() =>
        expect(props.onTender).toHaveBeenCalledExactlyOnceWith(
          { type, amountMinor: 25000, payerName: 'Ayesha Khan', providerRef: '1234' },
          { amount: '', cashReceived: '' }
        )
      );
    }
  );

  it('asks for the wallet payer first when the bill has no patient', () => {
    const { props } = setup({
      manualSettings: { RAAST: { destination: 'Till 123', allowReferenceSkip: false } },
    });
    chooseTender('RAAST');
    const payer = screen.getByLabelText('Payer’s name');
    expect(payer).toHaveValue('');
    expect(payer).toHaveFocus();
    fireEvent.change(screen.getByLabelText('Transaction ID (last 4–6 digits)'), {
      target: { value: '1234' },
    });
    fireEvent.keyDown(payer, { key: 'Enter' });
    expect(props.onTender).not.toHaveBeenCalled();
  });
});

describe('DEV-41 disabled payment explanations', () => {
  it.each([
    [{ disabled: true }, /Wait for the current counter action/],
    [{ balanceMinor: null }, /Refresh the bill/],
    [{ state: 'settled' as const, balanceMinor: 0 }, /already paid/],
    [{ blocked: true }, /Resolve the safety block/],
  ])('explains the payment lock %j', (props, reason) => {
    setup(props);
    const button = screen.getByRole('button', { name: 'Take payment' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(reason);
    expect(screen.getByText(reason)).toBeVisible();
  });

  it('explains missing card slip details until they are entered', () => {
    setup();
    chooseTender('CARD');
    const button = screen.getByRole('button', { name: 'Take payment' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/Enter the card reference and approval code/);
  });

  it('explains missing manual payment details until they are valid', () => {
    setup({ manualSettings: { RAAST: { destination: 'merchant', allowReferenceSkip: false } } });
    chooseTender('RAAST');
    const button = screen.getByRole('button', { name: 'Take payment' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/Enter the payer/);
    fireEvent.change(screen.getByLabelText('Payer’s name'), { target: { value: 'Customer' } });
    fireEvent.change(screen.getByLabelText('Transaction ID (last 4–6 digits)'), {
      target: { value: '1234' },
    });
    expect(button).toBeEnabled();
    expect(screen.queryByText(/Enter the payer/)).not.toBeInTheDocument();
  });
});

describe('DEV-863 prepaid balance', () => {
  it('defaults to what the prepaid balance covers, refuses more, and needs the customer PIN', async () => {
    const { props } = setup({ balanceMinor: 25000, prepaidBalanceMinor: 10000 });
    chooseTender('WALLET');
    expect(screen.getByText(/Prepaid balance: PKR 100\.00/)).toBeVisible();
    expect(screen.getByLabelText('Amount')).toHaveAttribute('placeholder', '100.00');
    const take = screen.getByRole('button', { name: 'Take payment' });
    expect(take).toBeDisabled();
    expect(screen.getByText('Ask the customer to enter their prepaid PIN.')).toBeVisible();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '150.00' } });
    fireEvent.change(screen.getByLabelText('Customer’s prepaid PIN'), {
      target: { value: '4821' },
    });
    expect(take).toBeDisabled();
    expect(screen.getByText('That is more than the customer’s prepaid balance.')).toBeVisible();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '' } });
    expect(take).toBeEnabled();
    fireEvent.click(take);
    await screen.findByText('Payment recorded.');
    expect(props.onTender).toHaveBeenCalledWith(
      { type: 'WALLET', amountMinor: 10000, prepaidPin: '4821' },
      { amount: '', cashReceived: '' }
    );
    // The PIN is single-use and never part of the saved draft.
    expect(screen.getByLabelText('Customer’s prepaid PIN')).toHaveValue('');
  });

  it('pays the whole balance due from prepaid funds when they cover it', async () => {
    const { props } = setup({ balanceMinor: 9800, prepaidBalanceMinor: 10000 });
    chooseTender('WALLET');
    fireEvent.change(screen.getByLabelText('Customer’s prepaid PIN'), {
      target: { value: '4821' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    await screen.findByText('Payment recorded.');
    expect(props.onTender).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'WALLET', amountMinor: 9800 }),
      expect.anything()
    );
  });
});

describe('DEV-875 bank transfer reference', () => {
  it('explains that a card number is not a transfer reference', () => {
    setup({ balanceMinor: 3000 });
    chooseTender('BANK_TRANSFER');
    fireEvent.change(screen.getByLabelText('Transfer reference'), {
      target: { value: '4242 4242 4242 4242' },
    });
    const button = screen.getByRole('button', { name: 'Take payment' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/looks like a card number/);
  });
  it('blocks amount-only and whitespace transfers, including Enter, until a reference is entered', async () => {
    const { props } = setup({ balanceMinor: 3000 });
    chooseTender('BANK_TRANSFER');
    const button = screen.getByRole('button', { name: 'Take payment' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/Enter the bank transfer reference/);
    const reference = screen.getByLabelText('Transfer reference');
    expect(reference).toHaveFocus();
    fireEvent.change(reference, { target: { value: '   ' } });
    expect(reference).toHaveAttribute('aria-invalid', 'true');
    fireEvent.keyDown(reference, { key: 'Enter' });
    fireEvent.click(button);
    expect(props.onTender).not.toHaveBeenCalled();
    fireEvent.change(reference, { target: { value: '  BANK/2026-001  ' } });
    expect(button).toBeEnabled();
    fireEvent.keyDown(reference, { key: 'Enter' });
    await waitFor(() => expect(props.onTender).toHaveBeenCalledOnce());
    expect(props.onTender).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'BANK_TRANSFER',
        amountMinor: 3000,
        providerRef: 'BANK/2026-001',
      }),
      { amount: '', cashReceived: '' }
    );
    await screen.findByText('Payment recorded.');
    expect(reference).toHaveValue('');
    expect(button).toBeDisabled();
  });
  it('restores and locks an uncertain bank reference until the outcome is checked', () => {
    const { props } = setup({
      initialDraft: {
        type: 'BANK_TRANSFER',
        amount: '30.00',
        cashReceived: '',
        providerRef: 'BANK-001',
      },
      recoveryOutcome: { status: 'unknown', message: 'Check the payment outcome.' },
    });
    expect(screen.getByLabelText('Transfer reference')).toHaveValue('BANK-001');
    expect(screen.getByLabelText('Transfer reference')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Take payment' }));
    expect(props.onTender).not.toHaveBeenCalled();
  });
});

describe('DEV-977 phase 2B: the Counter v2 payment sheet arrangement', () => {
  it('lays out methods, the form and the summary as the design draws them (A2, C4)', () => {
    const { container } = setup({
      tenders: [{ tenderId: 'cash-a', type: 'CASH', amountMinor: 10000 }],
      balanceMinor: 15000,
      summaryExtra: <button type="button">Back to bill</button>,
    });
    const root = container.firstElementChild as HTMLElement;
    const columns = [...root.children].map((child) =>
      child.hasAttribute('data-counter-pay-methods')
        ? 'methods'
        : child.hasAttribute('data-counter-pay-form')
          ? 'form'
          : child.getAttribute('aria-label') === 'Payment summary'
            ? 'summary'
            : child.tagName
    );
    expect(columns).toEqual(['methods', 'form', 'summary']);
    // Three columns from 1024px; the summary leads below it.
    expect(root.className).toContain('lg:grid-cols-[236px_minmax(0,1fr)_272px]');
    const summary = screen.getByRole('region', { name: 'Payment summary' });
    expect(summary.className).toContain('max-lg:order-first');
    // The summary holds what is paid, what is due and the counter's own controls.
    expect(within(summary).getByRole('list', { name: 'Recorded payments' })).toHaveTextContent(
      /1\. Cash · Recorded\s*100\.00/
    );
    expect(within(summary).getByText('Balance due').parentElement).toHaveTextContent('150.00');
    expect(within(summary).getByRole('button', { name: 'Back to bill' })).toBeInTheDocument();
    // The methods group and the form keep their own places.
    const methods = root.querySelector('[data-counter-pay-methods]') as HTMLElement;
    expect(within(methods).getByRole('group', { name: 'Payment method' })).toBeInTheDocument();
    const form = root.querySelector('[data-counter-pay-form]') as HTMLElement;
    expect(within(form).getByLabelText('Amount')).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Take payment' })).toBeInTheDocument();
  });

  it('draws each method as a card with a visual note, the name staying the method alone', () => {
    setup();
    const cash = tenderButton('CASH');
    expect(cash).toHaveAccessibleName('Cash');
    expect(cash).toHaveAttribute('data-counter-pay-method', 'CASH');
    expect(cash.className).toContain('min-h-14');
    const note = cash.parentElement!.querySelector('[data-counter-pay-note]');
    expect(note).toHaveAttribute('aria-hidden', 'true');
    expect(note).toHaveTextContent('Change worked out');
    expect(tenderButton('CARD').parentElement).toHaveTextContent('On the shop’s terminal');
    // The selected card is marked by its ink outline as well as aria-pressed.
    expect(cash).toHaveAttribute('aria-pressed', 'true');
    expect(cash.className).toContain('ring-text-strong');
    expect(tenderButton('CARD').className).not.toContain('ring-text-strong');
  });

  it('shows cash change in the success tone and quick cash as pills (C4)', () => {
    setup();
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '250.00' } });
    fireEvent.change(screen.getByLabelText('Cash received'), { target: { value: '1000' } });
    const change = screen.getByText('Change').closest('[data-counter-change]');
    expect(change).toHaveTextContent('750.00');
    expect(change?.className).toContain('bg-success/10');
    for (const pill of within(screen.getByRole('group', { name: 'Quick cash' })).getAllByRole(
      'button'
    ))
      expect(pill.className).toContain('rounded-full');
  });

  it('heads an unconfirmed payment as such, with its status and the check inside (A7)', () => {
    setup({
      state: 'error',
      initialDraft: { type: 'CASH', amount: '125.50', cashReceived: '200.00' },
      recoveryOutcome: { status: 'unknown', message: 'Check the saved payment.' },
      onCheckOutcome: vi.fn().mockResolvedValue({ status: 'unknown', message: 'Still unknown.' }),
    });
    const unknown = screen.getByRole('region', { name: 'Payment not confirmed' });
    expect(within(unknown).getByRole('status')).toHaveTextContent('Check the saved payment.');
    expect(within(unknown).getByRole('button', { name: 'Check payment outcome' })).toBeEnabled();
    // Every method stays locked while the outcome is unknown.
    for (const button of tenderButtons()) expect(button).toBeDisabled();
  });

  it('keeps one status line and no unconfirmed heading for an ordinary payment', () => {
    setup();
    expect(screen.queryByRole('region', { name: 'Payment not confirmed' })).toBeNull();
    expect(document.querySelectorAll('#tender-status')).toHaveLength(1);
  });

  it('draws the khata limit, what is used and what is left, and marks an over-limit charge (B1)', async () => {
    setup({
      loadKhataAccounts: vi
        .fn()
        .mockResolvedValue([
          { id: 'family-a', displayName: 'Family A', balanceMinor: 30000, creditLimitMinor: 50000 },
        ]),
    });
    chooseTender('KHATA');
    await screen.findByText(/Ledger balance/);
    const limit = document.querySelector('[data-counter-khata-limit]') as HTMLElement;
    expect(within(limit).getByText('Limit').nextElementSibling).toHaveTextContent('500.00');
    expect(within(limit).getByText('Used').nextElementSibling).toHaveTextContent('300.00');
    expect(within(limit).getByText('Available').nextElementSibling).toHaveTextContent('200.00');
    // The bill's 250.00 takes the account over its 500.00 limit.
    const meter = within(limit).getByRole('img');
    expect(meter).toHaveAccessibleName('550.00 of 500.00 limit used, over the limit');
    expect(meter).toHaveAttribute('data-over', 'true');
    expect(screen.getByText(/exceeds the family credit limit/)).toHaveAttribute('role', 'alert');
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '100' } });
    expect(within(limit).getByRole('img')).toHaveAccessibleName('400.00 of 500.00 limit used');
    expect(screen.queryByText(/exceeds the family credit limit/)).toBeNull();
  });
});

describe('DEV-977 phase 3: "Paid so far" in the Take payment summary (A2)', () => {
  it('adds up the payments the server recorded on a split bill, above their list', () => {
    setup({
      balanceMinor: 29400,
      tenders: [
        { tenderId: 'cash-a', type: 'CASH', amountMinor: 60000 },
        { tenderId: 'jazz-a', type: 'JAZZCASH', amountMinor: 12550 },
      ],
    });
    const summary = screen.getByRole('region', { name: 'Payment summary' });
    const paid = within(summary).getByRole('group', { name: 'Paid so far' });
    // The figure is the sum of the recorded payments, to the paisa: 600.00 + 125.50.
    expect(within(paid).getByText('Paid so far').parentElement).toHaveTextContent(
      /Paid so far\s*725\.50/
    );
    // The list it sums stays as it was, inside the same group.
    expect(within(paid).getByRole('list', { name: 'Recorded payments' })).toHaveTextContent(
      /1\. Cash · Recorded\s*600\.00\s*2\. JazzCash · Recorded\s*125\.50/
    );
    expect(within(summary).getByText('Balance due').parentElement).toHaveTextContent('294.00');
  });

  it('shows it for a part-paid bill reopened with one payment', () => {
    setup({
      balanceMinor: 15000,
      tenders: [{ tenderId: 'cash-a', type: 'CASH', amountMinor: 10000 }],
    });
    expect(screen.getByRole('group', { name: 'Paid so far' })).toHaveTextContent(
      /Paid so far\s*100\.00/
    );
  });

  it('shows no "Paid so far" before any payment is recorded', () => {
    setup({ balanceMinor: 25000, tenders: [] });
    expect(screen.queryByRole('group', { name: 'Paid so far' })).toBeNull();
    expect(screen.queryByText('Paid so far')).toBeNull();
  });
});
