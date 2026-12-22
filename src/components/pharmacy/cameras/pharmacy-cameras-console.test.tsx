import { selectFieldControl } from '@/lib/testing/select-field';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  modules: ['pharmacy-core'] as string[],
  workspace: vi.fn(),
  evidence: vi.fn(),
  evidenceReset: vi.fn(),
  invalidate: vi.fn(),
  grant: vi.fn(),
  revoke: vi.fn(),
  test: vi.fn(),
  register: vi.fn(),
  configure: vi.fn(),
  capture: vi.fn(),
  retention: vi.fn(),
  enroll: vi.fn(),
  liveGrant: vi.fn(),
  diagnose: vi.fn(),
}));
vi.mock('hls.js', () => ({
  default: class {
    static isSupported = () => true;
    static Events = { ERROR: 'error', MANIFEST_PARSED: 'parsed' };
    static ErrorTypes = { MEDIA_ERROR: 'mediaError' };
    on() {}
    destroy() {}
    loadSource() {}
    attachMedia() {}
  },
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/entitlements-provider', () => ({
  useEntitlements: () => ({ enabledModules: mocks.modules }),
}));
vi.mock('@/lib/trpc', () => {
  const mutation = (fn: ReturnType<typeof vi.fn>) => ({
    useMutation: () => ({ mutate: fn, mutateAsync: fn, isPending: false }),
  });
  return {
    trpc: {
      useUtils: () => ({
        pharmacyCameras: {
          workspace: { invalidate: mocks.invalidate },
          evidence: { reset: mocks.evidenceReset },
        },
      }),
      pharmacyCameras: {
        workspace: { useQuery: (...args: unknown[]) => mocks.workspace(...args) },
        evidence: { useQuery: (...args: unknown[]) => mocks.evidence(...args) },
        enrollGateway: mutation(mocks.enroll),
        testConnection: mutation(mocks.test),
        register: mutation(mocks.register),
        configure: mutation(mocks.configure),
        setRetention: mutation(mocks.retention),
        issueViewerGrant: mutation(mocks.grant),
        revokeViewerGrant: mutation(mocks.revoke),
        capturePending: mutation(mocks.capture),
        issueLiveViewGrant: mutation(mocks.liveGrant),
        configuredConnectionDiagnostics: {
          useMutation: () => ({
            mutate: mocks.diagnose,
            isPending: false,
            isError: false,
            data: mocks.diagnose.mock.results.at(-1)?.value,
          }),
        },
      },
    },
  };
});

import { PharmacyCamerasConsole } from './pharmacy-cameras-console';

function workspaceData(overrides: Record<string, unknown> = {}) {
  return {
    branches: [{ id: 'branch_a', name: 'Main branch' }],
    gateways: [
      {
        id: 'gw_1',
        name: 'Front gateway',
        branchId: 'branch_a',
        status: 'ACTIVE',
        retentionDays: 7,
      },
    ],
    cameras: [
      {
        id: 'cam_1',
        name: 'Counter camera',
        branchId: 'branch_a',
        gatewayId: 'gw_1',
        sourceRef: 'sim-counter-1',
        enabled: true,
        preset: 'COUNTER',
        temperatureZoneId: null,
        counterEvidence: true,
      },
    ],
    zones: [],
    presets: [],
    availability: { available: true, mode: 'simulated' },
    ...overrides,
  };
}
const ready = (data: unknown) => ({ data, isLoading: false, isError: false, refetch: vi.fn() });
const idleEvidence = {
  data: undefined,
  isLoading: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
};

beforeEach(() => {
  mocks.modules = ['pharmacy-core'];
  for (const fn of Object.values(mocks))
    if (typeof fn === 'function') (fn as ReturnType<typeof vi.fn>).mockReset();
  mocks.workspace.mockReturnValue(ready(workspaceData()));
  mocks.evidence.mockReturnValue(idleEvidence);
  mocks.grant.mockResolvedValue({ id: 'grant_1', expiresAt: new Date() });
});

describe('PharmacyCamerasConsole availability and access', () => {
  it('states the module is unavailable without querying cameras', () => {
    mocks.modules = [];
    render(<PharmacyCamerasConsole />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'You do not have access to Pharmacy cameras'
    );
    expect(screen.getByRole('alert')).toHaveTextContent('ask a workspace administrator');
    expect(screen.queryByRole('link', { name: /retry|try again/i })).not.toBeInTheDocument();
    expect(mocks.workspace).toHaveBeenCalledWith(undefined, { enabled: false, retry: false });
  });

  it('explains owner-only access on a FORBIDDEN read without a retry loop', () => {
    mocks.workspace.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: { data: { code: 'FORBIDDEN' } },
      refetch: vi.fn(),
    });
    render(<PharmacyCamerasConsole />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'You do not have access to Camera settings'
    );
    expect(screen.getByRole('alert')).toHaveTextContent('ask the owner');
    expect(screen.getByRole('link', { name: 'Back to dashboard' })).toHaveAttribute(
      'href',
      '/dashboard'
    );
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('offers a retry for a non-access load failure', () => {
    const refetch = vi.fn();
    mocks.workspace.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      error: new Error('x'),
      refetch,
    });
    render(<PharmacyCamerasConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('never simulates footage when no gateway is configured', () => {
    mocks.workspace.mockReturnValue(
      ready(workspaceData({ availability: { available: false, mode: 'unavailable' } }))
    );
    render(<PharmacyCamerasConsole />);
    expect(screen.getByText(/No camera footage is being simulated/)).toBeVisible();
    expect(screen.queryByRole('form', { name: 'Register a camera' })).not.toBeInTheDocument();
  });

  it('labels live video and recordings unavailable for every camera', () => {
    render(<PharmacyCamerasConsole />);
    expect(screen.getByText('Live video unavailable. Recordings unavailable.')).toBeVisible();
    expect(screen.queryByText(/Open live view/)).not.toBeInTheDocument();
  });
});

describe('PharmacyCameraWizard callbacks', () => {
  it('offers only the three simulator sources and tests through the callback', async () => {
    mocks.test.mockResolvedValue({ outcome: 'ok', discoveredProfile: 'Diagnostic simulator only' });
    render(<PharmacyCamerasConsole />);
    const form = screen.getByRole('form', { name: 'Register a camera' });
    const source = within(form).getByRole('combobox', { name: /^Simulator source/ });
    expect(
      within(selectFieldControl(source))
        .getAllByRole('option', { hidden: true })
        .map((option) => (option as HTMLOptionElement).value)
    ).toEqual(['sim-camera-1', 'sim-counter-1', 'sim-fridge-1']);
    fireEvent.change(
      selectFieldControl(within(form).getByRole('combobox', { name: 'Camera gateway' })),
      {
        target: { value: 'gw_1' },
      }
    );
    fireEvent.change(within(form).getByLabelText('Camera name'), { target: { value: 'Till' } });
    fireEvent.change(within(form).getByLabelText('Username'), { target: { value: 'placeholder' } });
    fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'placeholder' } });
    await act(async () => {
      fireEvent.submit(form);
    });
    expect(mocks.test).toHaveBeenCalledWith({ branchId: 'branch_a', sourceRef: 'sim-counter-1' });
    expect(within(form).getByRole('status')).toHaveTextContent(
      'not physical camera or live video proof'
    );
    expect(within(form).getByRole('button', { name: 'Register camera' })).toBeEnabled();
  });
});

describe('PharmacyCamerasConsole presets', () => {
  it('saves COUNTER through configure', () => {
    render(<PharmacyCamerasConsole />);
    const form = screen.getByRole('form', { name: 'Settings for Counter camera' });
    fireEvent.click(within(form).getByRole('button', { name: 'Save camera settings' }));
    expect(mocks.configure).toHaveBeenCalledWith({
      cameraId: 'cam_1',
      preset: 'COUNTER',
      temperatureZoneId: null,
      enabled: true,
    });
  });

  it('blocks a cold-chain preset when the branch has no cold-chain zone', () => {
    render(<PharmacyCamerasConsole />);
    const form = screen.getByRole('form', { name: 'Settings for Counter camera' });
    fireEvent.change(selectFieldControl(within(form).getByRole('combobox', { name: /^Preset/ })), {
      target: { value: 'COLD_CHAIN' },
    });
    expect(within(form).getByRole('status')).toHaveTextContent('No active cold-chain zone');
    expect(within(form).getByRole('button', { name: 'Save camera settings' })).toBeDisabled();
  });
});

describe('PharmacyCamerasConsole private evidence', () => {
  it.each(['close button', 'Escape'])('returns focus to the exact opener on %s', async (method) => {
    const data = workspaceData();
    mocks.workspace.mockReturnValue(
      ready({
        ...data,
        cameras: [...data.cameras, { ...data.cameras[0], id: 'cam_2', name: 'Second camera' }],
      })
    );
    render(<PharmacyCamerasConsole />);
    const opener = screen.getAllByRole('button', { name: 'Open private evidence' })[1]!;
    opener.focus();
    await act(async () => fireEvent.click(opener));

    const region = screen.getByRole('region', { name: 'Private evidence for Second camera' });
    expect(region).toHaveFocus();
    const close = within(region).getByRole('button', { name: 'Close evidence' });
    close.focus();
    if (method === 'Escape') fireEvent.keyDown(close, { key: 'Escape' });
    else fireEvent.click(close);

    expect(region).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Open private evidence' })[1]).toHaveFocus();
    expect(mocks.revoke).toHaveBeenCalledWith({ cameraId: 'cam_2', grantId: 'grant_1' });
  });

  it('keeps evidence closed if the grant arrives after dismissal', async () => {
    let issue: (grant: { id: string }) => void = () => {};
    mocks.grant.mockReturnValue(
      new Promise((resolve) => {
        issue = resolve;
      })
    );
    render(<PharmacyCamerasConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Open private evidence' }));
    const close = screen.getByRole('button', { name: 'Close evidence' });
    close.focus();
    fireEvent.keyDown(close, { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'Open private evidence' })).toHaveFocus();

    await act(async () => issue({ id: 'late-grant' }));
    expect(screen.queryByRole('button', { name: 'Close evidence' })).not.toBeInTheDocument();
    expect(mocks.revoke).toHaveBeenCalledWith({ cameraId: 'cam_1', grantId: 'late-grant' });
    expect(mocks.evidence).not.toHaveBeenCalledWith(
      { cameraId: 'cam_1', grantId: 'late-grant' },
      expect.anything()
    );
  });

  it('requests a grant, then reads evidence with it', async () => {
    render(<PharmacyCamerasConsole />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open private evidence' }));
    });
    expect(mocks.grant).toHaveBeenCalledWith({ cameraId: 'cam_1' });
    expect(mocks.evidence).toHaveBeenLastCalledWith(
      { cameraId: 'cam_1', grantId: 'grant_1' },
      { enabled: true, retry: false }
    );
  });

  it('shows daily close stills to the owner and revokes on close', async () => {
    mocks.evidence.mockImplementation((input: { grantId: string }) =>
      input.grantId
        ? {
            ...idleEvidence,
            data: [
              {
                id: 'ev_1',
                subjectKind: 'PHARMACY_DAILY_CLOSE',
                subjectId: 'close_1',
                status: 'CAPTURED',
                requestedAt: '2026-10-08T10:00:00.000Z',
                capturedAt: '2026-10-08T10:00:05.000Z',
                failureReason: null,
                image: 'data:image/png;base64,AA==',
              },
            ],
          }
        : idleEvidence
    );
    render(<PharmacyCamerasConsole />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open private evidence' }));
    });
    expect(screen.getByRole('img', { name: /daily close/i })).toHaveAttribute(
      'src',
      'data:image/png;base64,AA=='
    );
    fireEvent.click(screen.getByRole('button', { name: 'Close evidence' }));
    expect(mocks.revoke).toHaveBeenCalledWith({ cameraId: 'cam_1', grantId: 'grant_1' });
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(mocks.evidenceReset).toHaveBeenCalled();
  });

  it('clears cached stills when the grant is revoked or expires', async () => {
    let lost = false;
    mocks.evidence.mockImplementation((input: { grantId: string }) =>
      input.grantId && lost
        ? {
            data: [
              {
                id: 'ev_1',
                subjectKind: 'PHARMACY_TENDER',
                status: 'CAPTURED',
                requestedAt: '',
                capturedAt: '',
                image: 'data:image/png;base64,AA==',
              },
            ],
            isLoading: false,
            isError: true,
            isFetching: false,
            error: { data: { code: 'FORBIDDEN' } },
            refetch: vi.fn(),
          }
        : idleEvidence
    );
    const view = render(<PharmacyCamerasConsole />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open private evidence' }));
    });
    mocks.evidenceReset.mockClear();
    lost = true;
    await act(async () => {
      view.rerender(<PharmacyCamerasConsole />);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Viewer access expired or was revoked');
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(mocks.evidenceReset).toHaveBeenCalled();
    expect(mocks.evidence).toHaveBeenLastCalledWith(
      { cameraId: '', grantId: '' },
      { enabled: false, retry: false }
    );
  });

  it('reports a refused grant as access lost without reading evidence', async () => {
    mocks.grant.mockRejectedValue(Object.assign(new Error('no'), { data: { code: 'FORBIDDEN' } }));
    render(<PharmacyCamerasConsole />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open private evidence' }));
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Viewer access expired or was revoked');
    expect(mocks.evidence).not.toHaveBeenCalledWith(
      expect.objectContaining({ grantId: 'grant_1' }),
      expect.anything()
    );
  });
});

it('camera evidence drops its grant and cache when workspace access is lost', async () => {
  const view = render(<PharmacyCamerasConsole />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Open private evidence' }));
  });
  mocks.evidenceReset.mockClear();
  mocks.workspace.mockReturnValue({
    data: workspaceData(),
    isLoading: false,
    isError: true,
    error: { data: { code: 'FORBIDDEN' } },
    refetch: vi.fn(),
  });
  await act(async () => {
    view.rerender(<PharmacyCamerasConsole />);
  });
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  expect(mocks.evidenceReset).toHaveBeenCalled();
  expect(mocks.evidence).toHaveBeenLastCalledWith(
    { cameraId: '', grantId: '' },
    { enabled: false, retry: false }
  );
});

it('submits retention through the visible save button with the exact branch and days', () => {
  render(<PharmacyCamerasConsole />);
  const form = screen.getByRole('form', { name: 'Retention for Main branch' });
  fireEvent.change(within(form).getByLabelText('Retention days'), { target: { value: '1' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Save retention' }));
  expect(mocks.retention).toHaveBeenCalledExactlyOnceWith({ branchId: 'branch_a', days: 1 });
});

describe('PharmacyCamerasConsole configured gateway (DEV-740)', () => {
  const configured = (cameraOverrides: Record<string, unknown> = {}) =>
    workspaceData({
      availability: { available: true, mode: 'mediamtx' },
      organizationId: 'org_a',
      cameras: [
        {
          id: 'cam_1',
          name: 'Counter camera',
          branchId: 'branch_a',
          gatewayId: 'gw_1',
          sourceRef: 'counter-1',
          enabled: true,
          preset: 'COUNTER',
          temperatureZoneId: null,
          counterEvidence: true,
          ...cameraOverrides,
        },
      ],
    });

  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('probably');
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    mocks.liveGrant.mockResolvedValue({
      grantId: 'live_1',
      expiresAt: new Date(Date.now() + 60_000),
    });
  });

  it('offers configured setup without simulator sources or credential fields', () => {
    mocks.workspace.mockReturnValue(ready(configured()));
    render(<PharmacyCamerasConsole />);
    expect(screen.getByRole('form', { name: 'Register a configured gateway' })).toBeVisible();
    const cameraForm = screen.getByRole('form', { name: 'Register a configured camera' });
    expect(within(cameraForm).getByLabelText('Gateway stream path')).toBeVisible();
    expect(within(cameraForm).queryByLabelText('Password')).not.toBeInTheDocument();
    expect(within(cameraForm).queryByLabelText('Username')).not.toBeInTheDocument();
    expect(screen.queryByText(/Simulator source/)).not.toBeInTheDocument();
    expect(
      screen.queryByText('Live video unavailable. Recordings unavailable.')
    ).not.toBeInTheDocument();
  });

  it('registers a configured gateway with its exact URL', async () => {
    mocks.workspace.mockReturnValue(ready(configured()));
    mocks.enroll.mockResolvedValue({ id: 'gw_2' });
    render(<PharmacyCamerasConsole />);
    const form = screen.getByRole('form', { name: 'Register a configured gateway' });
    fireEvent.change(within(form).getByLabelText('Gateway name'), { target: { value: 'Main' } });
    fireEvent.change(within(form).getByLabelText(/Gateway URL/), {
      target: { value: 'https://camera-gateway.example.internal/' },
    });
    await act(async () => {
      fireEvent.submit(form);
    });
    expect(mocks.enroll).toHaveBeenCalledWith({
      branchId: 'branch_a',
      name: 'Main',
      baseUrl: 'https://camera-gateway.example.internal/',
      retentionDays: 7,
    });
  });

  it('registers a configured camera without credentials', async () => {
    mocks.workspace.mockReturnValue(ready(configured()));
    mocks.register.mockResolvedValue({ id: 'cam_2' });
    render(<PharmacyCamerasConsole />);
    const form = screen.getByRole('form', { name: 'Register a configured camera' });
    fireEvent.change(within(form).getByLabelText('Camera name'), { target: { value: 'Fridge' } });
    fireEvent.change(
      selectFieldControl(
        within(form).getByLabelText('Camera gateway', {
          selector: ':not([data-select-field-native][aria-hidden="true"])',
        })
      ),
      { target: { value: 'gw_1' } }
    );
    fireEvent.change(within(form).getByLabelText('Gateway stream path'), {
      target: { value: 'fridge-1' },
    });
    await act(async () => {
      fireEvent.submit(form);
    });
    expect(mocks.register).toHaveBeenCalledWith({
      branchId: 'branch_a',
      gatewayId: 'gw_1',
      name: 'Fridge',
      sourceRef: 'fridge-1',
      registerAnyway: false,
    });
    expect(within(form).getByRole('status')).toHaveTextContent('registered disabled');
  });

  it('shows binding IDs, runs the configured check and states snapshot capture is unsupported', () => {
    mocks.workspace.mockReturnValue(ready(configured()));
    mocks.diagnose.mockReturnValue({ outcome: 'ok' });
    render(<PharmacyCamerasConsole />);
    expect(screen.getByText('cam_1')).toBeVisible();
    expect(screen.getByText('gw_1')).toBeVisible();
    // Every identifier the server binding matches on.
    expect(screen.getByText('Branch ID').nextSibling).toHaveTextContent('branch_a');
    expect(screen.getByText('Organization ID').nextSibling).toHaveTextContent('org_a');
    expect(screen.getByRole('note')).toHaveTextContent(
      'no gateway snapshot service is configured for this camera'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Check configured connection' }));
    expect(mocks.diagnose).toHaveBeenCalledWith({ cameraId: 'cam_1' });
  });

  it.each([
    [{ outcome: 'ok', videoCodec: 'h265' }, 'Safari on Mac, iPhone and iPad plays it'],
    [{ outcome: 'relay-unsupported' }, 'Supported: MediaMTX v1.17.1 to v1.21.4'],
  ])('states the configured check result %j in plain words', (result, text) => {
    mocks.workspace.mockReturnValue(ready(configured()));
    mocks.diagnose.mockReturnValue(result);
    const view = render(<PharmacyCamerasConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Check configured connection' }));
    view.rerender(<PharmacyCamerasConsole />);
    expect(screen.getByText(new RegExp(text))).toBeVisible();
  });

  it('adds no H.265 line for an H.264 camera', () => {
    mocks.workspace.mockReturnValue(ready(configured()));
    mocks.diagnose.mockReturnValue({ outcome: 'ok', videoCodec: 'h264' });
    const view = render(<PharmacyCamerasConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Check configured connection' }));
    view.rerender(<PharmacyCamerasConsole />);
    expect(screen.getByText(/Supported manifest received/)).toBeVisible();
    expect(screen.queryByText(/H\.265/)).not.toBeInTheDocument();
  });

  it('opens live view on the pharmacy endpoint and releases the grant on close', async () => {
    mocks.workspace.mockReturnValue(ready(configured()));
    render(<PharmacyCamerasConsole />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open live view' }));
    });
    expect(mocks.liveGrant).toHaveBeenCalledWith({ cameraId: 'cam_1', previousGrantId: undefined });
    const video = screen.getByLabelText('Counter camera playback panel');
    expect(video).toHaveAttribute('src', '/api/pharmacy/cameras/cam_1/stream?grant=live_1');
    expect(video.getAttribute('src')).not.toMatch(/https?:|rtsp:|@/);
    fireEvent.click(screen.getByRole('button', { name: 'Close live view' }));
    expect(mocks.revoke).toHaveBeenCalledWith({ cameraId: 'cam_1', grantId: 'live_1' });
    expect(screen.queryByLabelText('Counter camera playback panel')).not.toBeInTheDocument();
  });

  it('closes live view for good when its camera is disabled', async () => {
    mocks.workspace.mockReturnValue(ready(configured()));
    const view = render(<PharmacyCamerasConsole />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open live view' }));
    });
    expect(screen.getByLabelText('Counter camera playback panel')).toBeInTheDocument();
    mocks.workspace.mockReturnValue(ready(configured({ enabled: false })));
    view.rerender(<PharmacyCamerasConsole />);
    expect(screen.queryByLabelText('Counter camera playback panel')).not.toBeInTheDocument();
    expect(mocks.revoke).toHaveBeenCalledWith({ cameraId: 'cam_1', grantId: 'live_1' });
    const grantsBefore = mocks.liveGrant.mock.calls.length;
    mocks.workspace.mockReturnValue(ready(configured()));
    await act(async () => {
      view.rerender(<PharmacyCamerasConsole />);
    });
    expect(screen.queryByLabelText('Counter camera playback panel')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open live view' })).toBeEnabled();
    expect(mocks.liveGrant).toHaveBeenCalledTimes(grantsBefore);
  });

  it('says evidence stills are configured only when the server reports a snapshot binding', () => {
    mocks.workspace.mockReturnValue(ready(configured({ evidenceStills: true })));
    render(<PharmacyCamerasConsole />);
    expect(screen.getByRole('note')).toHaveTextContent(
      'a gateway snapshot service is configured for this camera'
    );
    expect(screen.getByRole('note')).toHaveTextContent('needs verification on the real device');
  });

  it('keeps a disabled camera out of live view', () => {
    mocks.workspace.mockReturnValue(ready(configured({ enabled: false })));
    render(<PharmacyCamerasConsole />);
    expect(screen.getByRole('button', { name: 'Open live view' })).toBeDisabled();
    expect(screen.getByText(/Enable after the configured connection check passes/)).toBeVisible();
    expect(mocks.liveGrant).not.toHaveBeenCalled();
  });
});
