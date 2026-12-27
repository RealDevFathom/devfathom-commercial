import { ALL_VERTICALS } from '@/lib/vertical-catalog';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from 'next-auth';
import { type UIMessage, type UIMessageChunk, createUIMessageStreamResponse } from 'ai';
import { EntitlementsProvider } from '@/components/entitlements-provider';
import type { EntitlementView } from '@/lib/module-catalog';
import { useAssistant } from '@/lib/assistant-store';

const fixtures = vi.hoisted(() => ({
  session: vi.fn(),
  messages: [] as UIMessage[],
  reducedMotion: false,
  pharmacyAccess: vi.fn(),
}));
vi.mock('next-auth/react', () => ({ useSession: fixtures.session }));
vi.mock('@/lib/trpc', () => ({
  trpc: { pharmacyAccess: { navigation: { useQuery: fixtures.pharmacyAccess } } },
}));
vi.mock('motion/react', () => ({ useReducedMotion: () => fixtures.reducedMotion }));
// Seed tool states while retaining the installed SDK's transport, streaming,
// status changes, approval continuation, stop and unmount behavior.
vi.mock('@ai-sdk/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ai-sdk/react')>();
  return {
    ...actual,
    useChat: (options: Parameters<typeof actual.useChat>[0]) =>
      actual.useChat({ ...options, messages: fixtures.messages }),
  };
});

import { AssistantPanel } from './assistant-panel';

const user: Session['user'] = {
  id: 'synthetic-user-a',
  organizationId: 'synthetic-org-a',
  organizationSlug: 'synthetic',
  organizationStatus: 'ACTIVE',
  name: 'Synthetic User',
  email: 'synthetic@example.invalid',
  role: 'EMPLOYEE',
  department: 'QUALITY',
  title: 'Test',
  status: 'ACTIVE',
};
const fetchMock = vi.fn<typeof fetch>();
const scrollTo = vi.fn();

function entitlement(
  vertical: EntitlementView['vertical'] = 'AGENCY',
  enabledModules = ['projects', 'notes', 'meetings']
): EntitlementView {
  return {
    organizationId: user.organizationId,
    vertical,
    enabledModules,
    seatLimit: 5,
    activeSeats: 1,
    modules: [],
    limits: {},
  };
}
function panel(value = entitlement()) {
  return (
    <EntitlementsProvider value={value}>
      <AssistantPanel />
    </EntitlementsProvider>
  );
}
function response(chunks: UIMessageChunk[] = []) {
  return createUIMessageStreamResponse({
    stream: new ReadableStream({
      start(controller) {
        for (const chunk of [
          { type: 'start', messageId: 'synthetic-answer' },
          ...chunks,
          { type: 'finish', finishReason: 'stop' },
        ] as UIMessageChunk[])
          controller.enqueue(chunk);
        controller.close();
      },
    }),
  });
}
function answer(text = 'Synthetic answer') {
  return response([
    { type: 'text-start', id: 'text' },
    { type: 'text-delta', id: 'text', delta: text },
    { type: 'text-end', id: 'text' },
  ]);
}
function enter(text = 'Find my notes') {
  fireEvent.change(screen.getByLabelText('Your question'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
}
function tool(part: Record<string, unknown>, text?: string) {
  fixtures.messages = [
    {
      id: 'synthetic-tool-message',
      role: 'assistant',
      parts: [
        {
          type: 'tool-createNote',
          toolCallId: 'call',
          input: { title: 'Synthetic note' },
          ...part,
        },
        ...(text ? [{ type: 'text', text }] : []),
      ],
    } as UIMessage,
  ];
}
function pendingFetch() {
  let signal: AbortSignal | null | undefined;
  fetchMock.mockImplementation(
    (_url, options) =>
      new Promise((_resolve, reject) => {
        signal = options?.signal;
        signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), {
          once: true,
        });
      })
  );
  return () => signal;
}

function pharmacyAccess(capabilities: string[], overrides: Record<string, unknown> = {}) {
  fixtures.pharmacyAccess.mockReturnValue({
    data: {
      userId: user.id,
      organizationId: user.organizationId,
      capabilities,
      reportsGranted: capabilities.includes('reports:operational'),
      ...overrides,
    },
    isError: false,
  });
}

beforeEach(() => {
  fixtures.pharmacyAccess.mockReset();
  fixtures.pharmacyAccess.mockReturnValue({ data: undefined, isError: false });
  fixtures.messages = [];
  fixtures.reducedMotion = false;
  fixtures.session.mockReturnValue({ data: { user }, status: 'authenticated' });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => answer());
  vi.stubGlobal('fetch', fetchMock);
  Element.prototype.scrollTo = scrollTo;
  scrollTo.mockClear();
  useAssistant.setState({ open: true });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Ask Fathom context and suggestions', () => {
  it.each([
    ['AGENCY', ['projects', 'notes'], 'Your agency workspace', 'Show my open tasks'],
    ['HOSPITALITY', ['notes'], 'Your hospitality workspace', 'Find notes I can access'],
    [
      'RESTAURANT',
      ['restaurant-core', 'notes'],
      'Your restaurant workspace',
      'Find notes I can access',
    ],
    ['PHARMACY', ['pharmacy-core', 'notes'], 'Your pharmacy workspace', 'Find notes I can access'],
  ] as const)('uses canonical %s context', (vertical, modules, heading, suggestion) => {
    render(panel(entitlement(vertical, [...modules])));
    expect(screen.getByRole('heading', { name: heading })).toBeVisible();
    expect(screen.getByRole('button', { name: suggestion })).toBeEnabled();
    expect(screen.queryByText(/Aisha/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /financ|revenue|profit/i })
    ).not.toBeInTheDocument();
    if (vertical !== 'AGENCY')
      expect(screen.queryByRole('button', { name: /projects|tasks/i })).not.toBeInTheDocument();
  });
  it('describes existing Restaurant and Catering reports only under the canonical core entitlement', () => {
    const view = render(panel(entitlement('RESTAURANT', ['restaurant-core'])));
    expect(screen.getByText(/Restaurant and Catering reports/)).toBeVisible();
    expect(screen.queryByRole('button', { name: /catering/i })).not.toBeInTheDocument();
    view.rerender(panel(entitlement('RESTAURANT', [])));
    expect(screen.getByText(/Restaurant reports are not enabled/)).toBeVisible();
    expect(screen.queryByText(/Catering/)).not.toBeInTheDocument();
  });
  it('describes the existing Pharmacy report tool only when entitled', () => {
    pharmacyAccess(['reports:operational']);
    const view = render(panel(entitlement('PHARMACY', ['pharmacy-reports'])));
    expect(screen.getByText(/Report access is checked when you ask/)).toBeVisible();
    view.rerender(panel(entitlement('PHARMACY', [])));
    expect(screen.getByText(/Pharmacy reports are not enabled/)).toBeVisible();
  });
  it('offers no report prompts to a manager whose reports are only branch-scoped', () => {
    pharmacyAccess(['reports:operational'], { reportsGranted: false });
    render(panel(entitlement('PHARMACY', ['pharmacy-reports'])));
    expect(
      screen.queryByText(/or pharmacy reports|Report access is checked/)
    ).not.toBeInTheDocument();
  });
  it('gives a cashier stock and return starting points without report promises', () => {
    pharmacyAccess(['pharmacy:counter']);
    render(panel(entitlement('PHARMACY', ['pharmacy-counter', 'pharmacy-reports'])));
    expect(
      screen.queryByText(/or pharmacy reports|Report access is checked/)
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /sales|expiring|stock/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/No suggested actions/)).not.toBeInTheDocument();
    for (const name of [
      'Look up stock at the Counter',
      'Find a receipt for a return at the Counter',
    ]) {
      expect(screen.getByRole('link', { name })).toHaveAttribute('href', '/pharmacy/counter');
    }
  });
  it('closes the panel when following a counter starting point without sending a chat request', () => {
    pharmacyAccess(['pharmacy:counter']);
    render(panel(entitlement('PHARMACY', ['pharmacy-counter'])));
    const link = screen.getByRole('link', { name: 'Look up stock at the Counter' });
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);
    expect(useAssistant.getState().open).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(['EMPLOYEE', 'ADMIN'])(
    'uses server report access rather than inferring it from the %s role',
    (role) => {
      fixtures.session.mockReturnValue({
        data: { user: { ...user, role } },
        status: 'authenticated',
      });
      pharmacyAccess([]);
      const view = render(panel(entitlement('PHARMACY', ['pharmacy-reports'])));
      expect(
        screen.queryByText(/or pharmacy reports|Report access is checked/)
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /sales|expiring|stock/i })
      ).not.toBeInTheDocument();
      pharmacyAccess(['reports:operational']);
      view.rerender(panel(entitlement('PHARMACY', ['pharmacy-reports'])));
      expect(screen.getByRole('button', { name: "What are today's sales?" })).toBeEnabled();
      expect(screen.getByText(/or pharmacy reports/)).toBeVisible();
      expect(
        screen.queryByRole('navigation', { name: 'Counter shortcuts' })
      ).not.toBeInTheDocument();
    }
  );
  it.each(['pending', 'failed', 'another user', 'another workspace'])(
    'offers no pharmacy reports or counter shortcuts when access is %s',
    (state) => {
      if (state !== 'pending') {
        pharmacyAccess(['pharmacy:counter', 'reports:operational'], {
          ...(state === 'another user' ? { userId: 'synthetic-user-b' } : {}),
          ...(state === 'another workspace' ? { organizationId: 'synthetic-org-b' } : {}),
        });
        if (state === 'failed')
          fixtures.pharmacyAccess.mockReturnValue({
            ...fixtures.pharmacyAccess(),
            isError: true,
          });
      }
      render(panel(entitlement('PHARMACY', ['pharmacy-counter', 'pharmacy-reports'])));
      expect(
        screen.queryByText(/or pharmacy reports|Report access is checked/)
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: /sales|expiring|stock/i })
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole('navigation', { name: 'Counter shortcuts' })
      ).not.toBeInTheDocument();
    }
  );
  it('requires the counter license even when a cached capability allows counter access', () => {
    pharmacyAccess(['pharmacy:counter']);
    const view = render(panel(entitlement('PHARMACY', ['pharmacy-counter'])));
    expect(screen.getByRole('navigation', { name: 'Counter shortcuts' })).toBeVisible();
    view.rerender(panel(entitlement('PHARMACY', [])));
    expect(screen.queryByRole('navigation', { name: 'Counter shortcuts' })).not.toBeInTheDocument();
  });
  it.each(ALL_VERTICALS)(
    'offers shared projects and meetings in %s only when licensed',
    (vertical) => {
      const view = render(panel(entitlement(vertical, ['projects', 'meetings'])));
      expect(screen.getByRole('button', { name: 'Show my open tasks' })).toBeEnabled();
      expect(
        screen.getByRole('button', { name: 'What meetings are on my schedule?' })
      ).toBeEnabled();
      view.rerender(panel(entitlement(vertical, [])));
      expect(screen.queryByRole('button', { name: 'Show my open tasks' })).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'What meetings are on my schedule?' })
      ).not.toBeInTheDocument();
    }
  );
  it.each(ALL_VERTICALS)(
    'keys the permission lookup to the current member and tenant in %s',
    (vertical) => {
      render(panel(entitlement(vertical, [])));
      expect(fixtures.pharmacyAccess).toHaveBeenLastCalledWith(
        { userId: user.id, organizationId: user.organizationId },
        expect.objectContaining({ enabled: vertical === 'PHARMACY' })
      );
    }
  );
  it.each(['EMPLOYEE', 'HR', 'ADMIN'])(
    'does not infer financial grants from the %s role',
    (role) => {
      fixtures.session.mockReturnValue({
        data: { user: { ...user, role } },
        status: 'authenticated',
      });
      render(panel(entitlement('AGENCY', ['finance'])));
      expect(screen.queryByRole('button', { name: /finance/i })).not.toBeInTheDocument();
      if (role === 'ADMIN') {
        expect(screen.queryByText(/No suggested actions/)).not.toBeInTheDocument();
        expect(screen.getByText(/Type a question below to get started/)).toBeVisible();
      } else {
        expect(screen.getByText(/No suggested actions/)).toBeVisible();
      }
    }
  );
  it.each(['loading', 'unauthenticated'] as const)(
    'fails closed for %s session context',
    (status) => {
      fixtures.session.mockReturnValue({ data: null, status });
      render(panel());
      expect(screen.getByLabelText('Your question')).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'Show my open tasks' })).not.toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );
  it.each([undefined, 'UNKNOWN'])('fails closed for unknown business type %s', (vertical) => {
    render(panel({ ...entitlement(), vertical: vertical as EntitlementView['vertical'] }));
    expect(screen.getByText(/Workspace context is unavailable/)).toBeVisible();
    expect(screen.getByLabelText('Your question')).toBeDisabled();
  });
  it('does not use the URL as tenant or business-type authority', () => {
    window.history.replaceState({}, '', '/?vertical=AGENCY&organizationId=other');
    render(panel(entitlement('PHARMACY', [])));
    expect(screen.getByRole('heading', { name: 'Your pharmacy workspace' })).toBeVisible();
    window.history.replaceState({}, '', '/');
  });
  it('rejects a revoked session and hides suggestions', () => {
    fixtures.session.mockReturnValue({
      data: { user: { ...user, sessionRevoked: true } },
      status: 'authenticated',
    });
    render(panel());
    expect(screen.getByText(/Your session has ended/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });
});

describe('Ask Fathom initial focus', () => {
  it('focuses the question box, not the close button, when the panel opens', async () => {
    render(panel());
    await waitFor(() => expect(screen.getByLabelText('Your question')).toHaveFocus());
    expect(screen.getByRole('button', { name: 'Close assistant' })).not.toHaveFocus();
  });
});

describe('Ask Fathom request and result states', () => {
  it('shows setup guidance without retry or provider diagnostics and preserves the question', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error: "Ask Fathom isn't set up yet, contact support." }, { status: 503 })
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(panel());
    enter();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Ask Fathom isn't set up yet, contact support."
    );
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Your question')).toHaveValue('Find my notes');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText('Your question'), { key: 'Enter' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(log.mock.calls).toEqual([['ASSISTANT_REQUEST_FAILED']]);
    log.mockRestore();
  });
  it.each([
    [
      'company switched off',
      403,
      'Ask Fathom chat is disabled for your company.',
      'Ask Fathom chat is off for this organization.',
      false,
    ],
    [
      'demo workspace',
      403,
      'Not available in demo.',
      'Ask Fathom is not available in demo workspaces.',
      false,
    ],
    [
      'not set up',
      503,
      "Ask Fathom isn't set up yet, contact support.",
      "Ask Fathom isn't set up yet, contact support.",
      false,
    ],
    [
      'busy or unavailable',
      503,
      'Ask Fathom is currently unavailable. No cached answer was used.',
      "Ask Fathom can't answer right now.",
      true,
    ],
    [
      'too many requests',
      429,
      'Too many assistant requests.',
      'Too many questions in a short time.',
      true,
    ],
    ['permission denied', 403, 'Forbidden', 'Permission denied.', false],
  ])('says why in plain words: %s', async (_name, status, error, sentence, retryable) => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ error, detail: 'PROVIDER_SECRET' }, { status })
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(panel());
    enter();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(sentence);
    expect(alert).not.toHaveTextContent('PROVIDER_SECRET');
    expect(screen.queryByRole('button', { name: 'Try again' }) !== null).toBe(retryable);
    expect(screen.getByLabelText('Your question')).toHaveValue('Find my notes');
    expect(log.mock.calls).toEqual([['ASSISTANT_REQUEST_FAILED']]);
    log.mockRestore();
  });

  it('has no failure alert before a request fails', () => {
    render(panel());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
  it('offers pharmacy report example questions and hints on an empty send', () => {
    pharmacyAccess(['reports:operational']);
    render(panel(entitlement('PHARMACY', ['pharmacy-reports'])));
    expect(screen.getByRole('button', { name: "What are today's sales?" })).toBeEnabled();
    expect(
      screen.getByRole('button', { name: 'Which medicines are expiring soon?' })
    ).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText('Your question'), { key: 'Enter' });
    expect(screen.getByText('Type a question before sending.')).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'x' } });
    expect(screen.queryByText('Type a question before sending.')).not.toBeInTheDocument();
  });
  it('sends an entitled suggestion through the SDK and shows its response', async () => {
    render(panel());
    fireEvent.click(screen.getByRole('button', { name: 'Find notes I can access' }));
    expect(await screen.findByText('Synthetic answer')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).messages[0].parts[0].text).toBe(
      'Find notes I can access'
    );
    expect(screen.getByLabelText('Your question')).toHaveValue('');
  });
  it('retains the draft on provider failure and requires review before an explicit retry', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('synthetic provider diagnostic must not render', { status: 503 })
    );
    render(panel());
    enter();
    expect(await screen.findByRole('alert')).toHaveTextContent("Ask Fathom can't answer right now");
    expect(screen.getByRole('alert')).toHaveTextContent('if it keeps happening, contact support');
    expect(screen.getByRole('alert')).not.toHaveTextContent(/action results/i);
    expect(screen.getByRole('button', { name: 'Close assistant' })).toBeEnabled();
    expect(screen.getByRole('textbox')).toBeEnabled();
    expect(screen.getByLabelText('Your question')).toHaveValue('Find my notes');
    expect(screen.queryByText(/synthetic provider diagnostic/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByLabelText('Your question')).toHaveFocus();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Synthetic answer')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it.each([401, 403])(
    'shows permission denial for HTTP %s without a retry or discarded draft',
    async (status) => {
      fetchMock.mockResolvedValueOnce(new Response('denied', { status }));
      render(panel());
      enter();
      expect(await screen.findByRole('alert')).toHaveTextContent('Permission denied');
      expect(screen.getByLabelText('Your question')).toHaveValue('Find my notes');
      expect(screen.getByLabelText('Your question')).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    }
  );
  it('shows an explicit empty response and retains its question', async () => {
    fetchMock.mockResolvedValueOnce(response());
    render(panel());
    enter();
    expect(await screen.findByText(/No answer was returned/)).toBeVisible();
    expect(screen.getByLabelText('Your question')).toHaveValue('Find my notes');
  });
  it('shows pending status and stops the request without claiming rollback', async () => {
    const signal = pendingFetch();
    render(panel());
    enter();
    expect(await screen.findByText('Working on your request…')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(signal()?.aborted).toBe(true));
    expect(screen.getByText(/Completed actions are not undone/)).toBeVisible();
    expect(screen.getByLabelText('Your question')).toHaveValue('Find my notes');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])('sends explicit approval=%s and waits for a result', async (approved) => {
    tool({ state: 'approval-requested', approval: { id: 'approval' } });
    pendingFetch();
    render(panel());
    fireEvent.click(screen.getByRole('button', { name: approved ? 'Confirm & run' : 'Cancel' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(sent.messages[0].parts[0].approval.approved).toBe(approved);
    expect(
      screen.getByText(approved ? 'Approved — awaiting result' : 'Cancellation pending')
    ).toBeVisible();
    expect(screen.queryByText('Done')).not.toBeInTheDocument();
  });
  it('asks to prepare a resignation proposal and keeps the decision pending for HR', async () => {
    tool({
      type: 'tool-reviewResignation',
      input: { person: 'Alex', decision: 'APPROVED' },
      state: 'approval-requested',
      approval: { id: 'approval' },
    });
    pendingFetch();
    render(panel());
    expect(screen.getByText(/will stay pending until HR/)).toBeVisible();
    expect(screen.queryByText('APPROVED')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Prepare proposal' }));
    expect(await screen.findByText('Preparing proposal…')).toBeVisible();
  });

  it('reports a prepared proposal without claiming a final resignation decision', () => {
    tool({
      type: 'tool-reviewResignation',
      state: 'output-available',
      output: { status: 'PENDING', proposedDecision: 'DECLINED' },
    });
    render(panel());
    expect(screen.getByText(/HR must finalize the decision/)).toBeVisible();
    expect(screen.queryByText('Done')).not.toBeInTheDocument();
  });

  it('keeps a failed write visible even beside a successful answer and other tool result', () => {
    tool(
      { state: 'output-error', errorText: 'Synthetic write was denied' },
      'Other information is available.'
    );
    fixtures.messages[0].parts.push({
      type: 'tool-searchNotes',
      state: 'output-available',
      toolCallId: 'read',
      input: {},
      output: [],
    });
    render(panel());
    expect(screen.getByText('Synthetic write was denied')).toBeVisible();
    expect(screen.getByText('Other information is available.')).toBeVisible();
    expect(screen.queryByText('Done')).not.toBeInTheDocument();
  });
  it.each(['refusal', 'cannot_answer', 'unavailable'])(
    'shows Pharmacy %s output as failure',
    (kind) => {
      tool({
        type: 'tool-askPharmacyReports',
        state: 'output-available',
        output: { kind, message: 'Synthetic report unavailable' },
      });
      render(panel(entitlement('PHARMACY', ['pharmacy-reports'])));
      expect(screen.getByText('Synthetic report unavailable')).toBeVisible();
      expect(screen.queryByText('Done')).not.toBeInTheDocument();
      expect(screen.queryByText('Read pharmacy reports')).not.toBeInTheDocument();
    }
  );
  it.each([
    ['askPharmacyReports', 'pharmacy reports', 'PHARMACY', 'pharmacy-reports'],
    ['askPharmacyBusinessInsights', 'pharmacy business insights', 'PHARMACY', 'pharmacy-reports'],
    ['askPharmacyFinanceInsights', 'pharmacy finance insights', 'PHARMACY', 'pharmacy-reports'],
    ['askRestaurantReports', 'restaurant reports', 'RESTAURANT', 'restaurant-core'],
  ] as const)('labels successful %s as a read', (name, label, vertical, module) => {
    tool({
      type: `tool-${name}`,
      state: 'output-available',
      output: { kind: 'answer', claims: [] },
    });
    render(panel(entitlement(vertical, [module])));
    expect(screen.getByText(`Read ${label}`)).toBeVisible();
    expect(screen.queryByText('Done')).not.toBeInTheDocument();
  });
  it('lets mixed Urdu/English user text follow the paragraph direction', () => {
    const text = 'آج کی سیل کتنی ہے؟ Panadol 500mg کے 1,250 units اور PKR 45,300 کی ریفنڈ';
    fixtures.messages = [{ id: 'u1', role: 'user', parts: [{ type: 'text', text }] }];
    render(panel());
    expect(screen.getByText(text)).toHaveAttribute('dir', 'auto');
  });
  it('shows a declined tool as cancelled', () => {
    tool({ state: 'output-denied' });
    render(panel());
    expect(screen.getByText('Cancelled')).toBeVisible();
    expect(screen.queryByText('Done')).not.toBeInTheDocument();
  });
  it('shows a business refusal instead of a completed write', () => {
    tool({ state: 'output-available', output: { error: 'Synthetic action refused' } });
    render(panel());
    expect(screen.getByText('Synthetic action refused')).toBeVisible();
    expect(screen.queryByText('Done')).not.toBeInTheDocument();
  });
});

describe('Ask Fathom lifecycle and keyboard', () => {
  it('blocks a queued request if the tenant changes before transport fetch', async () => {
    const view = render(panel());
    expect(fetchMock).not.toHaveBeenCalled();
    enter('Prior tenant queued question');
    fixtures.session.mockReturnValue({
      data: { user: { ...user, organizationId: 'synthetic-org-b' } },
      status: 'authenticated',
    });
    view.rerender(panel({ ...entitlement(), organizationId: 'synthetic-org-b' }));
    // Let the real SDK resolve request options and invoke the old transport.
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByText('Prior tenant queued question')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Your question')).toHaveValue('');
    enter('New tenant question');
    expect(await screen.findByText('Synthetic answer')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][1]?.body)).not.toContain('Prior tenant queued question');
  });
  it('aborts and removes the old conversation when tenant context changes', async () => {
    const signal = pendingFetch();
    const view = render(panel());
    enter('Prior tenant draft');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fixtures.session.mockReturnValue({
      data: { user: { ...user, organizationId: 'synthetic-org-b' } },
      status: 'authenticated',
    });
    view.rerender(panel());
    expect(screen.queryByText('Prior tenant draft')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Your question')).toHaveValue('');
    expect(screen.getByLabelText('Your question')).toBeDisabled();
    await waitFor(() => expect(signal()?.aborted).toBe(true));
    fetchMock.mockImplementation(async () => answer('New tenant answer'));
    view.rerender(panel({ ...entitlement(), organizationId: 'synthetic-org-b' }));
    enter('New tenant question');
    expect(await screen.findByText('New tenant answer')).toBeVisible();
    expect(String(fetchMock.mock.calls[1][1]?.body)).not.toContain('Prior tenant draft');
  });
  it('preserves conversation across close/reopen and closes with Escape', async () => {
    render(panel());
    enter();
    expect(await screen.findByText('Synthetic answer')).toBeVisible();
    fireEvent.keyDown(screen.getByLabelText('Your question'), { key: 'Escape' });
    await waitFor(() => expect(useAssistant.getState().open).toBe(false));
    act(() => useAssistant.setState({ open: true }));
    expect(await screen.findByText('Synthetic answer')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('honors reduced motion for scrolling and uses a named dialog', async () => {
    fixtures.reducedMotion = true;
    render(panel());
    expect(screen.getByRole('dialog', { name: 'Ask Fathom' })).toBeVisible();
    enter();
    await screen.findByText('Synthetic answer');
    expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ behavior: 'auto' }));
  });
  it('keeps Shift+Enter and composing Enter local; Enter sends once', async () => {
    render(panel());
    const input = screen.getByLabelText('Your question');
    fireEvent.change(input, { target: { value: 'Keyboard question' } });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('Synthetic answer')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('ignores Enter while a reply is pending: one request and one user bubble', async () => {
    pendingFetch();
    render(panel());
    const input = screen.getByLabelText('Your question');
    fireEvent.change(input, { target: { value: 'Find my notes' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('Working on your request…')).toBeVisible();
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      screen
        .getAllByText('Find my notes')
        .filter((el) => el.tagName === 'P' && el.closest('.bg-primary'))
    ).toHaveLength(1);
  });
});

describe('reviewing the full action', () => {
  it.each([
    ['deleteTask', { taskId: 'task_12' }, 'task_12'],
    ['deleteTransaction', { id: 'tx_123' }, 'tx_123'],
    [
      'setNoteShares',
      {
        shares: [
          { person: 'Ana', permission: 'EDIT' },
          { person: 'Max', permission: 'VIEW' },
        ],
      },
      'Max',
    ],
    ['setNoteShares', { shares: [] }, 'Remove all shares'],
    ['setNoteShares', { shares: [{ person: 'Ana', permission: null }] }, 'Permission — VIEW'],
    ['setNoteShares', { shares: [{ person: 'Max' }] }, 'Replace all note shares'],
    ['addProjectMember', { person: 'Ana', role: null }, 'MEMBER'],
    ['updateMeeting', { attendees: [] }, 'Remove everyone except you'],
    ['setTaskAssignees', { assignees: ['Max'] }, 'Replace all assignees'],
    ['createInvoice', { currency: null, items: [{ quantity: 3, unitPrice: 700 }] }, 'USD'],
    ['createTransaction', { amount: 5 }, 'USD'],
    ['createRecurringExpense', { amount: 7 }, 'USD'],
    ['createInvoice', { items: [{ quantity: 3, unitPrice: 700 }] }, '700'],
    ['sendMessage', { text: 'Hello '.repeat(40) + 'End of message' }, 'End of message'],
  ] as const)('shows consequential fields for %s', (name, input, expected) => {
    tool({
      type: 'tool-' + name,
      input,
      state: 'approval-requested',
      approval: { id: 'approval' },
    });
    render(panel());
    expect(screen.getByRole('dialog')).toHaveTextContent(expected);
  });
  it('expires prior approval controls after the conversation moves on', () => {
    tool({ state: 'approval-requested', approval: { id: 'approval' } });
    fixtures.messages.push({
      id: 'newer',
      role: 'user',
      parts: [{ type: 'text', text: 'Another question' }],
    });
    render(panel());
    expect(screen.getByText(/Approval expired/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Confirm & run' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });

  it('distinguishes omitted input from an explicit clear action', () => {
    tool({
      type: 'tool-createTask',
      input: { title: 'Scope', assignees: null, dueDate: null },
      state: 'approval-requested',
      approval: { id: 'approval' },
    });
    render(panel());
    expect(screen.getByRole('dialog')).toHaveTextContent('You if you belong to the project');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('Clear');
  });

  it('shows the resolved target and prevents confirming an unresolved one', () => {
    const show = (requestReason: string) => {
      tool({
        type: 'tool-deleteProject',
        input: { project: 'Acme' },
        state: 'approval-requested',
        approval: { id: 'approval', requestReason },
      });
      return render(panel());
    };
    const view = show('Project Acme (p_1)');
    expect(screen.getByText('Project Acme (p_1)')).toBeVisible();
    view.unmount();
    show('Cannot confirm: provide an exact project name.');
    expect(screen.getByText(/provide an exact/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Confirm & run' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  });
});

describe('request size recovery', () => {
  it('allows a shorter question without discarding a valid history', async () => {
    fixtures.messages = [8000, 8000, 8000, 7900].map((n, i) => ({
      id: String(i),
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: 'a'.repeat(n) }],
    }));
    render(panel());
    enter('b'.repeat(200));
    expect(screen.getByRole('alert')).toHaveTextContent('Shorten the question');
    expect(fetchMock).not.toHaveBeenCalled();
    enter('Hi');
    expect(await screen.findByText('Synthetic answer')).toBeVisible();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).messages).toHaveLength(5);
  });
  it('keeps oversized drafts editable and out of future requests', async () => {
    render(panel());
    const field = screen.getByLabelText('Your question');
    const text = 'q'.repeat(8001);
    fireEvent.change(field, { target: { value: text } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(screen.getByRole('alert')).toHaveTextContent('8,000');
    expect(field).toHaveValue(text);
    expect(fetchMock).not.toHaveBeenCalled();
    enter('Hi');
    expect(await screen.findByText('Synthetic answer')).toBeVisible();
    expect(fetchMock.mock.calls[0][1]?.body).not.toContain(text);
  });
  it('can discard rejected history after HTTP 413 while keeping the draft', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 413 }));
    render(panel());
    enter('First draft');
    fireEvent.click(await screen.findByRole('button', { name: 'Start new chat' }));
    expect(screen.getByLabelText('Your question')).toHaveValue('First draft');
    enter('Hi');
    expect(await screen.findByText('Synthetic answer')).toBeVisible();
    const sent = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(sent.messages).toHaveLength(1);
    expect(sent.messages[0].parts[0].text).toEqual('Hi');
  });
});
