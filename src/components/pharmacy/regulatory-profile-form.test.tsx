import { selectFieldControl } from '@/lib/testing/select-field';
import { EntitlementsProvider } from '@/components/entitlements-provider';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SaveError = {
  data: { validation: Record<string, string[]> };
  message: string;
};

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  fetch: vi.fn(),
  onError: undefined as ((error: SaveError) => void) | undefined,
  provinceMutate: vi.fn(),
  provinceOnSuccess: undefined as
    ((result: { branchId: string; provinceCode: string; changed: boolean }) => void) | undefined,
  provinceOnError: undefined as ((error: SaveError) => void) | undefined,
}));

// The coverage-hours panel has its own query and its own tests
// (pharmacist-coverage-hours.test.tsx); here it only needs to render.
vi.mock('./pharmacist-coverage-hours', () => ({
  PharmacistCoverageHoursPanel: ({ branchId }: { branchId: string }) => (
    <div data-testid="pharmacist-coverage-hours">{branchId}</div>
  ),
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ pharmacyOnboarding: { regulatory: { fetch: mocks.fetch } } }),
    pharmacyOnboarding: {
      saveRegulatoryProfile: {
        useMutation: (options: { onError: (error: SaveError) => void }) => {
          mocks.onError = options.onError;
          return { mutate: mocks.mutate, isPending: false };
        },
      },
      setBranchProvince: {
        useMutation: (options: {
          onSuccess: NonNullable<typeof mocks.provinceOnSuccess>;
          onError: (error: SaveError) => void;
        }) => {
          mocks.provinceOnSuccess = options.onSuccess;
          mocks.provinceOnError = options.onError;
          return { mutate: mocks.provinceMutate, isPending: false };
        },
      },
    },
  },
}));

import { PharmacyRegulatoryProfileForm } from './regulatory-profile-form';

const initial: Parameters<typeof PharmacyRegulatoryProfileForm>[0]['initial'] = {
  branches: [
    {
      id: 'branch-1',
      name: 'Main pharmacy',
      addressLine: '12 Mall Road',
      city: 'Lahore',
      provinceCode: 'PK-PB',
    },
  ],
  selectedBranchId: 'branch-1',
  jurisdictions: [],
  versions: [],
};

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

it('uses the touch size for the save button (QA 11.05)', () => {
  render(<PharmacyRegulatoryProfileForm initial={initial} />);
  expect(screen.getByRole('button', { name: 'Save this version' })).toHaveClass('h-11');
});

it('focuses and scrolls to the licence evidence picker when evidence is missing (QA 11.01)', () => {
  const scrollIntoView = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoView;
  render(<PharmacyRegulatoryProfileForm initial={initial} />);
  act(() =>
    mocks.onError!({
      data: { validation: { licenceEvidenceFileRef: ['Upload a scan of the licence.'] } },
      message: 'Invalid profile',
    })
  );
  const picker = document.getElementById('licenceEvidence')!;
  expect(picker).toHaveFocus();
  expect(scrollIntoView).toHaveBeenCalled();
  expect(screen.getByText('Upload a scan of the licence.')).toBeVisible();
});

it('clears the stale evidence message on choosing a file and shows the upload failure (QA 11.02)', async () => {
  render(<PharmacyRegulatoryProfileForm initial={initial} />);
  act(() =>
    mocks.onError!({
      data: { validation: { licenceEvidenceFileRef: ['Upload a scan of the licence.'] } },
      message: 'Invalid profile',
    })
  );
  expect(screen.getByText('Upload a scan of the licence.')).toBeInTheDocument();
  const fetchMock = vi.fn().mockResolvedValue({
    ok: false,
    json: async () => ({ error: 'Uploads are unavailable right now.' }),
  });
  vi.stubGlobal('fetch', fetchMock);
  const picker = document.getElementById('licenceEvidence')!;
  await act(async () => {
    fireEvent.change(picker, {
      target: { files: [new File(['x'], 'licence.pdf', { type: 'application/pdf' })] },
    });
  });
  expect(screen.queryByText('Upload a scan of the licence.')).not.toBeInTheDocument();
  expect(screen.getByText('Uploads are unavailable right now.')).toBeInTheDocument();
  vi.unstubAllGlobals();
});

it('shows one province line, labels the registration dates and roster plainly, and hides the provisional category (QA 11.03)', () => {
  const { container } = render(<PharmacyRegulatoryProfileForm initial={initial} />);
  expect(screen.queryByText('Province', { selector: 'label' })).not.toBeInTheDocument();
  expect(screen.getByLabelText('Pharmacist registration valid from')).toBeInTheDocument();
  expect(screen.getByLabelText('Pharmacist registration valid to')).toBeInTheDocument();
  expect(screen.getByText(/Nothing is uploaded here/)).toBeInTheDocument();
  const text = container.textContent ?? '';
  expect(text).not.toContain('Provisional — awaiting DevFathom rule review');
  expect(text).toContain('DevFathom must confirm the licence categories for this province');
  expect(text).not.toContain('never edited');
});

it('opens with one sentence saying whether the branch can sell today and what to do (QA 11.04)', () => {
  render(
    <PharmacyRegulatoryProfileForm
      initial={{
        ...initial,
        jurisdictions: [{ ...punjabRules, provisional: false, licenceCategories: ['RETAIL'] }],
      }}
    />
  );
  const line = screen.getByTestId('selling-status-line');
  expect(line).toHaveTextContent('Main pharmacy cannot sell today, because no licence record');
  expect(line).toHaveTextContent('The owner records the first version below.');
});

function licenceVersion(overrides: Record<string, unknown> = {}) {
  return {
    id: 'profile-1',
    branchId: 'branch-1',
    version: 3,
    effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    effectiveTo: null,
    provinceCode: 'PK-PB',
    licenceCategory: 'RETAIL',
    licenceNumber: 'LIC-1',
    licenceValidFrom: new Date('2026-01-01T00:00:00Z'),
    licenceValidTo: new Date('2027-12-31T00:00:00Z'),
    licenceEvidenceFileRef: 'evidence-1',
    permittedSchedules: ['OTC'],
    qualifiedPersonRegistration: 'REG-1',
    qualifiedPersonValidFrom: new Date('2026-01-01T00:00:00Z'),
    qualifiedPersonValidTo: new Date('2027-12-31T00:00:00Z'),
    qualifiedPersonCoverageRosterRef: null,
    ntn: null,
    strn: null,
    fiscalStatus: 'REGISTERED',
    retentionPolicy: null,
    premises: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    isPlaceholder: false,
    jurisdictionRuleSetId: 'rules-1',
    effective: true,
    inForce: true,
    licenceExpired: false,
    qualifiedPersonCoverageExpired: false,
    ...overrides,
  } as unknown as (typeof initial)['versions'][number];
}

it('does not promise a sale when a licence record is in force: approval and a pharmacist are also needed (QA 11.04)', () => {
  render(
    <PharmacyRegulatoryProfileForm
      initial={{
        ...initial,
        jurisdictions: [{ ...punjabRules, provisional: false, licenceCategories: ['RETAIL'] }],
        versions: [licenceVersion()],
      }}
    />
  );
  const line = screen.getByTestId('selling-status-line');
  expect(line).toHaveTextContent('Main pharmacy has a licence record in force (version 3)');
  expect(line).toHaveTextContent('DevFathom approval');
  expect(line).toHaveTextContent('a pharmacist on duty');
  expect(line).not.toHaveTextContent('can sell today');
});

it('says the branch cannot sell when the licence record is not in force (QA 11.04)', () => {
  render(
    <PharmacyRegulatoryProfileForm
      initial={{
        ...initial,
        jurisdictions: [{ ...punjabRules, provisional: false, licenceCategories: ['RETAIL'] }],
        versions: [licenceVersion({ inForce: false, licenceExpired: true })],
      }}
    />
  );
  const line = screen.getByTestId('selling-status-line');
  expect(line).toHaveTextContent(
    'Main pharmacy cannot sell today, because its licence has expired'
  );
  expect(line).not.toHaveTextContent('in force');
});

it('says the branch cannot sell while the province rules are provisional (QA 11.04)', () => {
  render(<PharmacyRegulatoryProfileForm initial={{ ...initial, jurisdictions: [punjabRules] }} />);
  const line = screen.getByTestId('selling-status-line');
  expect(line).toHaveTextContent('cannot sell today, because DevFathom has not yet confirmed');
  expect(line).toHaveTextContent('Nothing for you to do until DevFathom confirms them');
});

it('sends the configured pharmacy phone to the supported profile save procedure', () => {
  render(<PharmacyRegulatoryProfileForm initial={initial} />);
  const phone = screen.getByLabelText('Pharmacy phone (optional)');
  expect(phone).toHaveAttribute('type', 'tel');
  expect(phone).toHaveAttribute('maxlength', '60');
  fireEvent.change(phone, { target: { value: '  +92 (42) 123-4567  ' } });
  fireEvent.submit(phone.closest('form')!);
  expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      branchId: 'branch-1',
      premisesPhone: '+92 (42) 123-4567',
    })
  );
});

it('submits the optional registered name the owner enters on the branch profile', () => {
  render(<PharmacyRegulatoryProfileForm initial={initial} />);
  const name = screen.getByLabelText('Registered name on the drug-sale licence (optional)');
  fireEvent.change(name, { target: { value: '  Market Pharmacy  ' } });
  fireEvent.submit(name.closest('form')!);
  expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      branchId: 'branch-1',
      registeredName: 'Market Pharmacy',
    })
  );
});

it('shows the pharmacist coverage hours for the selected branch (DEV-846)', () => {
  render(<PharmacyRegulatoryProfileForm initial={initial} />);
  expect(screen.getByTestId('pharmacist-coverage-hours')).toHaveTextContent('branch-1');
});

it('preserves the entered phone and focuses its field when the server rejects it', () => {
  render(<PharmacyRegulatoryProfileForm initial={initial} />);
  const phone = screen.getByLabelText('Pharmacy phone (optional)');
  fireEvent.change(phone, { target: { value: '042-1234567' } });
  act(() =>
    mocks.onError!({
      data: { validation: { premisesPhone: ['A phone number is at most 60 characters.'] } },
      message: 'Invalid profile',
    })
  );
  expect(phone).toHaveValue('042-1234567');
  expect(phone).toHaveFocus();
  expect(phone).toHaveAttribute('aria-invalid', 'true');
  expect(phone).toHaveAttribute('aria-describedby', 'premisesPhone-error');
  expect(screen.getByRole('alert')).toHaveTextContent('A phone number is at most 60 characters.');
});

type Initial = Parameters<typeof PharmacyRegulatoryProfileForm>[0]['initial'];
type JurisdictionOption = Initial['jurisdictions'][number];
type VersionRow = Initial['versions'][number];

const punjabRules: JurisdictionOption = {
  id: 'pk_pb_provisional_v1',
  provinceCode: 'PK-PB',
  provinceName: 'Punjab',
  version: 1,
  effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
  licenceCategories: [],
  permittedSchedules: [],
  provisional: true,
};

const sindhBranch: Initial = {
  branches: [
    {
      id: 'branch-sd',
      name: 'Karachi branch',
      addressLine: '4 Clifton Road',
      city: 'Karachi',
      provinceCode: 'PK-SD',
    },
  ],
  selectedBranchId: 'branch-sd',
  jurisdictions: [punjabRules],
  versions: [],
};

it("locks the province to a Sindh branch and says Sindh's rules are not published, never offering Punjab (#977)", () => {
  render(<PharmacyRegulatoryProfileForm initial={sindhBranch} />);
  const line = document.getElementById('provinceCode-line')!;
  expect(line).toHaveTextContent('Sindh (rules not published yet)');
  expect(line).not.toHaveTextContent('Punjab');
  expect(screen.getAllByText('Province')).toHaveLength(1);
  expect(document.querySelector('input[name="provinceCode"]')).toHaveValue('PK-SD');
  expect(
    screen
      .getAllByRole('status')
      .some((notice) => notice.textContent?.startsWith('Sindh rules are not published yet.'))
  ).toBe(true);
  // The server decides by the version's effective date, so the form still
  // submits the branch's own province rather than guessing from today's rules.
  const save = screen.getByRole('button', { name: 'Save this version' });
  expect(save).toBeEnabled();
  fireEvent.submit(save.closest('form')!);
  expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ branchId: 'branch-sd', provinceCode: 'PK-SD' })
  );
});

it("submits the branch's own province, matched to its published rules (#977)", () => {
  render(
    <PharmacyRegulatoryProfileForm
      initial={{
        ...initial,
        // Stored without the country prefix, published with it.
        branches: [{ ...initial.branches[0]!, provinceCode: 'PB' }],
        jurisdictions: [
          {
            ...punjabRules,
            id: 'pk_sd_v1',
            provinceCode: 'PK-SD',
            provinceName: 'Sindh',
          },
          { ...punjabRules, provisional: false, licenceCategories: ['RETAIL'] },
        ],
      }}
    />
  );
  const province = document.querySelector<HTMLInputElement>('input[name="provinceCode"]')!;
  expect(province).toHaveValue('PK-PB');
  expect(screen.getByRole('button', { name: 'Save this version' })).toBeEnabled();
  fireEvent.submit(province.closest('form')!);
  expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ branchId: 'branch-1', provinceCode: 'PK-PB' })
  );
});

it('labels the open version that cannot operate "Not in force", not "Superseded" (#977)', () => {
  const version = {
    id: 'profile-1',
    branchId: 'branch-sd',
    version: 1,
    effectiveFrom: new Date('2026-11-01T00:00:00.000Z'),
    effectiveTo: null,
    provinceCode: 'PK-PB',
    provinceName: 'Punjab',
    licenceCategory: 'PROVISIONAL',
    licenceNumber: 'LIC-1',
    licenceValidFrom: new Date('2026-01-01T00:00:00.000Z'),
    licenceValidTo: new Date('2030-01-01T00:00:00.000Z'),
    qualifiedPersonRegistration: 'QP-1',
    qualifiedPersonValidFrom: new Date('2026-01-01T00:00:00.000Z'),
    qualifiedPersonValidTo: new Date('2030-01-01T00:00:00.000Z'),
    effective: true,
    inForce: false,
    licenceExpired: false,
    qualifiedPersonCoverageExpired: false,
    premisesCompletionDue: false,
  } as unknown as VersionRow;
  const closed = {
    ...version,
    id: 'profile-0',
    version: 0,
    effectiveFrom: new Date('2026-10-01T00:00:00.000Z'),
    effectiveTo: new Date('2026-11-01T00:00:00.000Z'),
    effective: false,
  } as VersionRow;
  render(
    <PharmacyRegulatoryProfileForm initial={{ ...sindhBranch, versions: [version, closed] }} />
  );
  const rows = screen.getAllByRole('row').slice(1);
  expect(rows[0]).toHaveTextContent('Not in force');
  expect(rows[0]).not.toHaveTextContent('Superseded');
  expect(rows[1]).toHaveTextContent('Superseded');
});

it("replaces the previous branch's premises with the selected branch's and saves those", () => {
  const twoBranches = {
    ...initial,
    branches: [
      ...initial.branches,
      {
        id: 'branch-2',
        name: 'Gulberg pharmacy',
        addressLine: '7 Main Boulevard',
        city: 'Faisalabad',
        provinceCode: 'PK-PB',
      },
    ],
  };
  mocks.fetch.mockReturnValue(new Promise(() => {}));
  render(<PharmacyRegulatoryProfileForm initial={twoBranches} />);
  expect(screen.getByLabelText('Premises address')).toHaveValue('12 Mall Road');
  expect(screen.getByLabelText('Premises city')).toHaveValue('Lahore');

  fireEvent.change(
    selectFieldControl(
      screen.getByLabelText('Which branch is this profile for?', {
        selector: ':not([data-select-field-native][aria-hidden="true"])',
      })
    ),
    {
      target: { value: 'branch-2' },
    }
  );

  const address = screen.getByLabelText('Premises address');
  expect(address).toHaveValue('7 Main Boulevard');
  expect(screen.getByLabelText('Premises city')).toHaveValue('Faisalabad');
  fireEvent.submit(address.closest('form')!);
  expect(mocks.mutate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      branchId: 'branch-2',
      premisesAddressLine: '7 Main Boulevard',
      premisesCity: 'Faisalabad',
    })
  );
});

it("blames DevFathom's unreviewed rule config, not the province, when categories and schedules are empty (#1237)", () => {
  const { container } = render(<PharmacyRegulatoryProfileForm initial={initial} />);
  const text = container.textContent ?? '';
  expect(text).toContain("DevFathom's licence category list for this province is unreviewed");
  expect(text).toContain("DevFathom's schedule list for this province is unreviewed");
  expect(text).toContain('operating gate stays in place');
  expect(text).not.toContain('This province has not published');
});

describe('branch province (QA-3)', () => {
  it('offers every province, preselects the branch’s own, and saves only a change', () => {
    mocks.fetch.mockResolvedValue(initial);
    render(<PharmacyRegulatoryProfileForm initial={initial} />);
    const picker = screen.getByLabelText('Province this branch operates in', {
      selector: ':not([data-select-field-native][aria-hidden="true"])',
    });
    expect(selectFieldControl(picker)).toHaveValue('PK-PB');
    expect(
      Array.from(selectFieldControl(picker).querySelectorAll('option')).map((o) => o.textContent)
    ).toContain('Sindh');
    const save = screen.getByRole('button', { name: 'Save province' });
    expect(save).toBeDisabled();
    fireEvent.change(selectFieldControl(picker), { target: { value: 'PK-SD' } });
    expect(save).toBeEnabled();
    fireEvent.submit(save.closest('form')!);
    expect(mocks.provinceMutate).toHaveBeenCalledExactlyOnceWith({
      branchId: 'branch-1',
      provinceCode: 'PK-SD',
    });
    // The regulatory profile save is a separate action.
    expect(mocks.mutate).not.toHaveBeenCalled();
    act(() =>
      mocks.provinceOnSuccess!({ branchId: 'branch-1', provinceCode: 'PK-SD', changed: true })
    );
    expect(
      screen
        .getAllByRole('status')
        .some((notice) => notice.textContent === 'Main pharmacy now operates in Sindh.')
    ).toBe(true);
    expect(mocks.fetch).toHaveBeenCalledWith({ branchId: 'branch-1' });
  });

  it('shows a refused change on the province picker', () => {
    render(<PharmacyRegulatoryProfileForm initial={initial} />);
    const picker = screen.getByLabelText('Province this branch operates in', {
      selector: ':not([data-select-field-native][aria-hidden="true"])',
    });
    fireEvent.change(selectFieldControl(picker), { target: { value: 'PK-KP' } });
    act(() =>
      mocks.provinceOnError!({
        data: { validation: { provinceCode: ['Choose the province this branch operates in.'] } },
        message: 'Invalid',
      })
    );
    expect(picker).toHaveAttribute('aria-invalid', 'true');
    expect(picker).toHaveAttribute('aria-describedby', 'branch-province-error');
    expect(selectFieldControl(picker)).toHaveValue('PK-KP');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Choose the province this branch operates in.'
    );
  });
});

const jurisdictions = [
  {
    id: 'pb',
    provinceCode: 'PK-PB',
    provinceName: 'Punjab',
    version: 1,
    effectiveFrom: new Date('2026-01-01'),
    licenceCategories: ['PHARMACY'],
    permittedSchedules: ['RX'],
    provisional: false,
  },
  {
    id: 'sd',
    provinceCode: 'PK-SD',
    provinceName: 'Sindh',
    version: 1,
    effectiveFrom: new Date('2026-01-01'),
    licenceCategories: [],
    permittedSchedules: [],
    provisional: true,
  },
];

it('shows a warning for a branch in a provisional province and none for confirmed rules', () => {
  const { unmount } = render(
    <PharmacyRegulatoryProfileForm
      initial={{
        ...initial,
        branches: [{ ...initial.branches[0]!, provinceCode: 'PK-SD' }],
        jurisdictions,
      }}
    />
  );
  expect(screen.getByRole('status')).toHaveTextContent('Sindh rules are provisional');
  expect(screen.getByText('Pending legal review')).toHaveAttribute('data-tone', 'warning');
  unmount();
  render(
    <PharmacyRegulatoryProfileForm
      initial={{
        ...initial,
        branches: [{ ...initial.branches[0]!, provinceCode: 'PK-PB' }],
        jurisdictions,
      }}
    />
  );
  expect(screen.queryByText('Pending legal review')).not.toBeInTheDocument();
});

it('shows the pending warning for a branch stored with the bare province code', () => {
  render(
    <PharmacyRegulatoryProfileForm
      initial={{
        ...initial,
        branches: [{ ...initial.branches[0]!, provinceCode: 'SD' }],
        jurisdictions,
      }}
    />
  );
  expect(screen.getByRole('status')).toHaveTextContent('Sindh rules are provisional');
});

it('keeps the effective profile warning when newer published rules and the draft are confirmed', () => {
  const version = {
    id: 'version-1',
    branchId: 'branch-1',
    version: 1,
    provinceCode: 'PK-SD',
    provinceName: 'Sindh',
    pendingLegalReview: true,
    effective: true,
    inForce: false,
    effectiveFrom: new Date('2026-01-01'),
    effectiveTo: null,
    licenceCategory: 'PHARMACY',
    licenceNumber: 'LIC-1',
    licenceValidFrom: new Date('2026-01-01'),
    licenceValidTo: new Date('2027-01-01'),
    licenceEvidenceFileRef: 'evidence',
    permittedSchedules: [],
    qualifiedPersonRegistration: 'QP-1',
    qualifiedPersonValidFrom: new Date('2026-01-01'),
    qualifiedPersonValidTo: new Date('2027-01-01'),
    qualifiedPersonCoverageRosterRef: 'roster',
    ntn: null,
    strn: null,
    fiscalStatus: 'UNREGISTERED',
    retentionPolicy: {},
    premises: {},
    createdAt: new Date('2026-01-01'),
    isPlaceholder: false,
    jurisdictionRuleSetId: 'old-sindh',
    premisesCompletionDue: false,
    licenceExpired: false,
    qualifiedPersonCoverageExpired: false,
  } satisfies Parameters<typeof PharmacyRegulatoryProfileForm>[0]['initial']['versions'][number];
  render(
    <PharmacyRegulatoryProfileForm
      initial={{
        ...initial,
        branches: [{ ...initial.branches[0]!, provinceCode: 'PK-SD' }],
        jurisdictions: jurisdictions.map((jurisdiction) => ({
          ...jurisdiction,
          provisional: false,
        })),
        versions: [version],
      }}
    />
  );
  expect(screen.getByRole('status')).toHaveTextContent('Sindh rules are provisional');
  expect(screen.getByRole('status')).toHaveTextContent(
    'Recording a profile does not approve them for production use'
  );
});

it('tells the owner to record a new profile when confirmed successor rules exist (DEV-99)', () => {
  const version = {
    id: 'test_profile',
    version: 1,
    effective: true,
    inForce: false,
    provinceCode: 'TEST_ONLY',
    provinceName: 'TEST_ONLY',
    effectiveFrom: new Date('2026-01-01'),
    pendingLegalReview: true,
    licenceValidFrom: new Date('2026-01-01'),
    licenceValidTo: new Date('2030-01-01'),
    qualifiedPersonValidFrom: new Date('2026-01-01'),
    qualifiedPersonValidTo: new Date('2030-01-01'),
    newerConfirmedRuleSet: { version: 2, effectiveFrom: new Date('2026-06-01') },
  } as VersionRow;
  render(<PharmacyRegulatoryProfileForm initial={{ ...initial, versions: [version] }} />);
  const notice = screen.getByText(/A newer confirmed rule set is available/);
  expect(notice).toHaveTextContent('TEST_ONLY, version 2');
  expect(notice).toHaveTextContent('The owner must record a new profile version');
  expect(mocks.mutate).not.toHaveBeenCalled();
  expect(screen.getByText('Pending legal review')).toBeInTheDocument();
});

it('prefills the regulatory effective date at 00:30 in Karachi', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-11-02T00:30:00+05:00'));
    render(
      <EntitlementsProvider value={{ timeZone: 'Asia/Karachi' } as never}>
        <PharmacyRegulatoryProfileForm initial={initial} />
      </EntitlementsProvider>
    );
    expect(document.querySelector('#effectiveFrom')).toHaveValue('2026-11-02');
  } finally {
    vi.useRealTimers();
  }
});
