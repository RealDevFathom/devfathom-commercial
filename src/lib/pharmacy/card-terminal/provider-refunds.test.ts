// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PharmacyTerminalRefundEvent } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { CardTerminalAttempt } from './store';
import {
  changeProviderRefund,
  loadOriginalReview,
  mayCorrectRole,
  otherRefundCorrectionApprovers,
  outstandingProviderRefunds,
  recordTerminalRefundRoot,
  refundCalendarDay,
  reversedTenderRefundIds,
} from './provider-refunds';

const dependencies = vi.hoisted(() => ({
  post: vi.fn(),
  reverse: vi.fn(),
  owner: vi.fn(),
  reviewers: vi.fn(),
}));
vi.mock('@/lib/finance/journal', () => ({
  postJournalEntry: dependencies.post,
  reverseJournalEntry: dependencies.reverse,
}));
vi.mock('../procurement-access', () => ({ actorIsPharmacyOwner: dependencies.owner }));
vi.mock('./review-approvers', () => ({ otherCardTerminalReviewers: dependencies.reviewers }));

const now = new Date('2026-11-18T20:00:00Z');
const scope = {
  organizationId: 'synthetic-business',
  branchId: 'synthetic-branch',
  actorId: 'finance',
};
const attempt: CardTerminalAttempt = {
  organizationId: scope.organizationId,
  branchId: scope.branchId,
  id: 'attempt-id',
  attemptKey: 'synthetic-attempt',
  saleId: 'sale-id',
  deviceId: 'device-id',
  terminalId: 'terminal-id',
  provider: 'FAKE_TERMINAL',
  amountMinor: 1251,
  currency: 'PKR',
  businessDate: new Date('2026-11-18'),
  status: 'REVERSED',
  approvedAmountMinor: null,
  providerRef: 'SLIP-a',
  approvalCode: null,
  cardBrand: null,
  cardLast4: null,
  declineCode: null,
  statusChecks: 0,
  tenderId: null,
  reviewReason: null,
  resolvedById: 'reviewer',
  actorId: 'cashier',
  resolutionReason: 'Slip shows a charge',
  resolutionRef: 'SLIP-a',
  sentAt: now,
  resolvedAt: now,
  createdAt: now,
};
const authority = {
  ownerAuthority: false,
  roleIdentity: 'role-reviewer',
  roleRules: ['ALLOW:finance:read'],
};
const owed: PharmacyTerminalRefundEvent = {
  organizationId: scope.organizationId,
  branchId: scope.branchId,
  id: 'review:' + attempt.id,
  attemptId: attempt.id,
  refundId: null,
  previousId: null,
  kind: 'OWED',
  amountMinor: 1251,
  remainingMinor: 1251,
  settledOn: null,
  selfApproved: false,
  actorId: 'reviewer',
  reason: 'Slip shows a charge',
  slipRef: 'SLIP-a',
  ...authority,
  secondApproverId: null,
  terminalConfirmed: false,
  commandKey: 'review:' + attempt.id,
  journalId: 'journal-owed',
  createdAt: now,
};

type Change = Parameters<typeof changeProviderRefund>[2];
const settlement: Change = {
  previousId: owed.id,
  kind: 'SETTLED',
  commandKey: 'synthetic-command',
  reason: 'Provider statement confirmed',
  slipRef: 'SLIP-settlement',
};
const pin = { pinVerified: true };
const evidenceError = {
  code: 'BAD_REQUEST',
  message: 'Supply a reason and an opaque slip reference.',
};
const amountConflict = {
  code: 'CONFLICT',
  message: 'The amount exceeds or conflicts with the recorded obligation.',
};
const transitionConflict = {
  code: 'CONFLICT',
  message: 'This correction conflicts with the recorded charge or settlement.',
};
const evidenceCases = [
  { reason: '', slipRef: 'SLIP-a' },
  { reason: ' ab ', slipRef: 'SLIP-a' },
  { reason: 'x'.repeat(201), slipRef: 'SLIP-a' },
  { reason: 'Valid reason', slipRef: '' },
  { reason: 'Valid reason', slipRef: 'x'.repeat(65) },
  { reason: 'Valid reason', slipRef: 'has whitespace' },
];

function harness(previous = owed, row = attempt) {
  const raw = vi.fn().mockResolvedValue([]);
  const events = {
    findFirst: vi
      .fn()
      .mockImplementation(({ where }: { where: { id?: string } }) =>
        Promise.resolve(where.id === previous.id ? previous : null)
      ),
    findUnique: vi.fn().mockResolvedValue(null),
    findUniqueOrThrow: vi.fn().mockResolvedValue(previous),
    findMany: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockImplementation(({ data }) => Promise.resolve(data)),
  };
  const attempts = {
    findFirst: vi.fn().mockResolvedValue(null),
    findFirstOrThrow: vi.fn().mockResolvedValue(row),
  };
  const user = vi.fn().mockResolvedValue({
    role: 'ADMIN',
    organizationRoleId: authority.roleIdentity,
    organizationRole: { permissions: [{ capability: 'finance:read', effect: 'ALLOW' }] },
  });
  const organization = vi.fn().mockResolvedValue({ timezone: 'Asia/Karachi' });
  const audit = {
    findFirst: vi.fn().mockResolvedValue(null),
    create: vi.fn().mockResolvedValue({}),
  };
  // P29: the slip claim is its own database function; it is answered apart from the projections
  // so those tests' raw-query expectations are unchanged.
  const claim = vi.fn().mockResolvedValue([{ claimed: true }]);
  const db = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.join('?').includes('pharmacy_claim_terminal_slip')
        ? claim(strings, ...values)
        : raw(strings, ...values),
    pharmacyTerminalRefundEvent: events,
    pharmacyCardTerminalAttempt: attempts,
    user: { findFirstOrThrow: user },
    organization: { findUniqueOrThrow: organization },
    auditLog: audit,
  } as unknown as ScopedDb;
  return { db, raw, claim, events, attempts, organization, user, audit };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  vi.resetAllMocks();
  dependencies.post.mockResolvedValue({ id: 'journal-posted' });
  dependencies.reverse.mockResolvedValue({ id: 'journal-reversed' });
  dependencies.owner.mockResolvedValue(false);
  dependencies.reviewers.mockResolvedValue([]);
});
afterEach(() => vi.useRealTimers());

describe('recordTerminalRefundRoot', () => {
  it('records an uncharged review without posting and snapshots the actual reviewer role', async () => {
    const { db, user, events } = harness();
    user.mockResolvedValue({
      role: 'ADMIN',
      organizationRoleId: null,
      organizationRole: {
        permissions: [
          { capability: 'finance:write', effect: 'DENY' },
          { capability: 'finance:read', effect: 'ALLOW' },
        ],
      },
    });
    const result = await recordTerminalRefundRoot(
      db,
      scope,
      {
        ...attempt,
        status: 'DECLINED',
        providerRef: null,
        resolutionReason: 'abc',
        resolutionRef: 'x',
      },
      { terminalConfirmed: false }
    );
    expect(result).toMatchObject({
      id: 'review:attempt-id',
      commandKey: 'review:attempt-id',
      kind: 'DECLINED',
      amountMinor: 1251,
      remainingMinor: 0,
      actorId: 'reviewer',
      roleIdentity: 'base:ADMIN',
      roleRules: ['ALLOW:finance:read', 'DENY:finance:write'],
      terminalConfirmed: false,
      journalId: null,
      createdAt: now,
    });
    expect(user).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: { organizationId: scope.organizationId, id: 'reviewer', status: 'ACTIVE' },
      })
    );
    expect(events.create).toHaveBeenCalledExactlyOnceWith({ data: result });
    expect(dependencies.post).not.toHaveBeenCalled();
  });

  it('books a charged review at the maximum, with exact evidence limits and original source', async () => {
    const { db } = harness();
    const result = await recordTerminalRefundRoot(
      db,
      scope,
      {
        ...attempt,
        approvedAmountMinor: 2147483647,
        resolutionReason: 'x'.repeat(200),
        resolutionRef: 'x'.repeat(64),
      },
      { terminalConfirmed: true, verifiedAmountMinor: 2147483647 }
    );
    expect(result).toMatchObject({
      kind: 'OWED',
      amountMinor: 2147483647,
      remainingMinor: 2147483647,
      journalId: 'journal-posted',
    });
    expect(dependencies.post).toHaveBeenCalledExactlyOnceWith(
      db,
      scope,
      expect.objectContaining({
        occurredAt: now,
        idempotencyKey: 'terminal-refund:review:attempt-id',
        lines: [
          {
            amountMinor: 2147483647,
            branchId: scope.branchId,
            sourceLineId: attempt.id,
            accountCode: 'BANK',
            side: 'DEBIT',
          },
          {
            amountMinor: 2147483647,
            branchId: scope.branchId,
            sourceLineId: attempt.id,
            accountCode: 'CARD_REFUNDS_PAYABLE',
            side: 'CREDIT',
          },
        ],
      })
    );
  });

  it('uses tender refund amount, actor and sales clearing instead of the approved charge amount', async () => {
    const { db, user } = harness();
    const result = await recordTerminalRefundRoot(
      db,
      scope,
      {
        ...attempt,
        status: 'SETTLED',
        approvedAmountMinor: 1251,
        resolvedById: null,
      },
      {
        terminalConfirmed: true,
        refund: { id: 'refund-id', reason: 'Returned sale', amountMinor: 1 },
      }
    );
    expect(result).toMatchObject({
      id: 'refund:refund-id',
      refundId: 'refund-id',
      amountMinor: 1,
      remainingMinor: 1,
      kind: 'OWED',
      actorId: scope.actorId,
      reason: 'Returned sale',
      slipRef: 'SLIP-a',
    });
    expect(user).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: scope.organizationId, id: scope.actorId, status: 'ACTIVE' },
      })
    );
    expect(dependencies.post).toHaveBeenCalledWith(
      db,
      scope,
      expect.objectContaining({
        lines: [
          {
            amountMinor: 1,
            branchId: scope.branchId,
            sourceLineId: 'refund-id',
            accountCode: 'SALES_CLEARING',
            side: 'DEBIT',
          },
          {
            amountMinor: 1,
            branchId: scope.branchId,
            sourceLineId: 'refund-id',
            accountCode: 'CARD_REFUNDS_PAYABLE',
            side: 'CREDIT',
          },
        ],
      })
    );
  });

  it.each([
    { resolutionReason: null },
    { resolutionRef: null },
    { resolvedById: null },
    { status: 'MANUAL_REVIEW' },
  ] satisfies Partial<CardTerminalAttempt>[])('refuses an incomplete review: %j', async (patch) => {
    const { db, events } = harness();
    await expect(
      recordTerminalRefundRoot(db, scope, { ...attempt, ...patch }, { terminalConfirmed: false })
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'No completed review or settled tender for this refund.',
    });
    expect(events.create).not.toHaveBeenCalled();
  });

  it.each(evidenceCases)('rejects invalid evidence: %j', async ({ reason, slipRef }) => {
    const { db, events } = harness();
    await expect(
      recordTerminalRefundRoot(
        db,
        scope,
        {
          ...attempt,
          resolutionReason: reason || '   ',
          resolutionRef: slipRef || ' ',
        },
        { terminalConfirmed: false }
      )
    ).rejects.toMatchObject(evidenceError);
    expect(events.create).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.1, NaN, Infinity, 2147483648])(
    'refuses invalid minor units %s without booking',
    async (amountMinor) => {
      const { db, events } = harness();
      await expect(
        recordTerminalRefundRoot(
          db,
          scope,
          { ...attempt, amountMinor },
          { terminalConfirmed: false }
        )
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: 'Verify the amount charged from the provider statement.',
      });
      expect(dependencies.post).not.toHaveBeenCalled();
      expect(events.create).not.toHaveBeenCalled();
    }
  );

  it('requires an independently verified amount for a mismatched unknown approval', async () => {
    const row = { ...attempt, reviewReason: 'Terminal approved a different amount' };
    const { db, events } = harness();
    await expect(
      recordTerminalRefundRoot(db, scope, row, { terminalConfirmed: false })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(events.create).not.toHaveBeenCalled();
    await expect(
      recordTerminalRefundRoot(db, scope, row, {
        terminalConfirmed: false,
        verifiedAmountMinor: 417,
      })
    ).resolves.toMatchObject({ amountMinor: 417, remainingMinor: 417 });
  });

  it('refuses a verified amount that disagrees with the known approval', async () => {
    const { db, events } = harness();
    await expect(
      recordTerminalRefundRoot(
        db,
        scope,
        { ...attempt, approvedAmountMinor: 1251 },
        { terminalConfirmed: true, verifiedAmountMinor: 1250 }
      )
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'The slip amount differs from the terminal approval.',
    });
    expect(events.create).not.toHaveBeenCalled();
  });
});

describe('changeProviderRefund', () => {
  it('settles exact minor units on the tenant calendar date and writes an audit', async () => {
    const { db, audit, raw, organization } = harness();
    const result = await changeProviderRefund(
      db,
      scope,
      { ...settlement, settlementAmountMinor: 1 },
      pin
    );
    expect(result).toMatchObject({
      previousId: owed.id,
      amountMinor: 1,
      remainingMinor: 1250,
      commandKey: 'action:synthetic-command',
      settledOn: new Date('2026-11-19'),
      kind: 'SETTLED',
      actorId: scope.actorId,
      journalId: 'journal-posted',
    });
    expect(raw.mock.calls[0]?.slice(1)).toEqual([owed.id, scope.organizationId, scope.branchId]);
    expect(organization).toHaveBeenCalledExactlyOnceWith({
      where: { id: scope.organizationId },
      select: { timezone: true },
    });
    expect(dependencies.post).toHaveBeenCalledExactlyOnceWith(
      db,
      scope,
      expect.objectContaining({
        occurredAt: new Date('2026-11-19'),
        lines: [
          {
            amountMinor: 1,
            branchId: scope.branchId,
            sourceLineId: attempt.id,
            accountCode: 'CARD_REFUNDS_PAYABLE',
            side: 'DEBIT',
          },
          {
            amountMinor: 1,
            branchId: scope.branchId,
            sourceLineId: attempt.id,
            accountCode: 'BANK',
            side: 'CREDIT',
          },
        ],
      })
    );
    expect(audit.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        targetId: result.id,
        actorId: scope.actorId,
        metadata: expect.objectContaining({
          previousId: owed.id,
          branchId: scope.branchId,
          pinVerified: true,
          selfApproved: false,
        }),
      }),
    });
  });

  it('accepts the entire maximum obligation and a real leap day', async () => {
    const { db } = harness({ ...owed, amountMinor: 2147483647, remainingMinor: 2147483647 });
    await expect(
      changeProviderRefund(db, scope, { ...settlement, settledOn: '2024-02-29' }, pin)
    ).resolves.toMatchObject({
      amountMinor: 2147483647,
      remainingMinor: 0,
      settledOn: new Date('2024-02-29'),
    });
  });

  it('requires PIN before inspecting data', async () => {
    const { db, raw } = harness();
    await expect(
      changeProviderRefund(db, scope, settlement, { pinVerified: false })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(raw).not.toHaveBeenCalled();
  });

  it.each(evidenceCases)('refuses invalid evidence before locking: %j', async (evidence) => {
    const { db, raw } = harness();
    await expect(
      changeProviderRefund(db, scope, { ...settlement, ...evidence }, pin)
    ).rejects.toMatchObject(evidenceError);
    expect(raw).not.toHaveBeenCalled();
  });

  it.each([{ reason: 'Evidence ' + '0'.repeat(13) }, { slipRef: 'REF-' + '0'.repeat(13) }])(
    'refuses synthetic card-like digits before locking',
    async (evidence) => {
      const { db, raw } = harness();
      await expect(
        changeProviderRefund(db, scope, { ...settlement, ...evidence }, pin)
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Remove card data from the refund evidence.',
      });
      expect(raw).not.toHaveBeenCalled();
    }
  );

  it('refuses a missing scoped predecessor', async () => {
    const { db, attempts, events } = harness();
    await expect(
      changeProviderRefund(db, scope, { ...settlement, previousId: 'missing' }, pin)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(events.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: 'missing',
        organizationId: scope.organizationId,
        branchId: scope.branchId,
      },
    });
    expect(attempts.findFirstOrThrow).not.toHaveBeenCalled();
  });

  it('refuses self-review of a charge when another reviewer is available', async () => {
    const { db } = harness(owed, { ...attempt, actorId: scope.actorId });
    dependencies.reviewers.mockResolvedValue([{ id: 'independent-reviewer' }]);
    await expect(changeProviderRefund(db, scope, settlement, pin)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Another manager or owner must review this payment.',
    });
  });

  it('refuses to cancel a voided bill refund', async () => {
    const { db, raw } = harness({ ...owed, refundId: 'voided-refund' });
    raw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ status: 'VOID' }]);
    await expect(
      changeProviderRefund(db, scope, { ...settlement, kind: 'DECLINED' }, pin)
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'A voided bill requires its terminal payment to remain refunded.',
    });
  });

  it.each([
    ['original', true, false],
    ['predecessor', false, true],
  ] as const)(
    'checks authority against the %s decision',
    async (_, originalOwner, previousOwner) => {
      const { db, events } = harness({ ...owed, ownerAuthority: previousOwner });
      events.findUniqueOrThrow.mockResolvedValue({ ...owed, ownerAuthority: originalOwner });
      await expect(
        changeProviderRefund(db, scope, { ...settlement, kind: 'DECLINED' }, pin)
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'This correction requires the same or higher review authority.',
      });
      expect(events.create).not.toHaveBeenCalled();
    }
  );

  it('refuses undeclared or non-owner self-approval and accepts an eligible independent approver', async () => {
    const { db, events } = harness({ ...owed, actorId: scope.actorId });
    const change = { ...settlement, kind: 'DECLINED' as const };
    const refusal = {
      code: 'FORBIDDEN',
      message: expect.stringContaining('Independent approval is required'),
    };
    await expect(
      changeProviderRefund(db, scope, change, { ...pin, declareSelfApproval: true })
    ).rejects.toMatchObject(refusal);
    expect(events.create).not.toHaveBeenCalled();
    dependencies.owner.mockResolvedValue(true);
    await expect(changeProviderRefund(db, scope, change, pin)).rejects.toMatchObject(refusal);
    dependencies.reviewers.mockResolvedValue([{ id: 'eligible-witness' }]);
    await expect(
      changeProviderRefund(db, scope, change, { ...pin, secondApproverId: 'unknown-witness' })
    ).rejects.toMatchObject(refusal);
    const result = await changeProviderRefund(db, scope, change, {
      ...pin,
      secondApproverId: 'eligible-witness',
    });
    expect(result).toMatchObject({
      kind: 'DECLINED',
      remainingMinor: 0,
      secondApproverId: 'eligible-witness',
      selfApproved: false,
      journalId: 'journal-reversed',
    });
    expect(dependencies.reverse).toHaveBeenCalledExactlyOnceWith(
      db,
      scope,
      expect.objectContaining({
        entryId: owed.journalId,
        reason: change.reason,
        at: now,
      })
    );
  });

  it('audits declared self-approval for a sole owner', async () => {
    const { db, audit } = harness({ ...owed, actorId: scope.actorId });
    dependencies.owner.mockResolvedValue(true);
    const result = await changeProviderRefund(
      db,
      scope,
      { ...settlement, kind: 'DECLINED' },
      {
        ...pin,
        declareSelfApproval: true,
      }
    );
    expect(result).toMatchObject({ selfApproved: true, secondApproverId: null });
    expect(audit.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        metadata: expect.objectContaining({ selfApproved: true, soloOwner: true }),
      }),
    });
  });

  it.each([0, -1, 1.5, 1252, 2147483648, NaN, Infinity])(
    'refuses invalid settlement amount %s',
    async (settlementAmountMinor) => {
      const { db, events } = harness();
      await expect(
        changeProviderRefund(db, scope, { ...settlement, settlementAmountMinor }, pin)
      ).rejects.toMatchObject(amountConflict);
      expect(events.create).not.toHaveBeenCalled();
      expect(dependencies.post).not.toHaveBeenCalled();
    }
  );

  it.each(['', '2024-02-30', '2024-01-99'])(
    'refuses invalid settlement date %j',
    async (settledOn) => {
      const { db, events } = harness();
      await expect(
        changeProviderRefund(db, scope, { ...settlement, settledOn }, pin)
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Enter a valid settlement date.' });
      expect(events.create).not.toHaveBeenCalled();
    }
  );

  it('refuses tomorrow in the tenant calendar', async () => {
    const { db } = harness();
    await expect(
      changeProviderRefund(db, scope, { ...settlement, settledOn: '2026-11-20' }, pin)
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Settlement date cannot be in the future.',
    });
  });

  it('returns an exact replay without posting but refuses altered evidence or a fork', async () => {
    const { db, events, audit } = harness();
    const replay = {
      ...owed,
      id: 'previously-settled-event',
      kind: 'SETTLED',
      previousId: owed.id,
      amountMinor: 1,
      actorId: scope.actorId,
      reason: settlement.reason,
      slipRef: settlement.slipRef,
      settledOn: new Date('2026-11-18'),
      commandKey: 'action:' + settlement.commandKey,
    };
    const input = { ...settlement, settlementAmountMinor: 1 };
    // P29: the second lookup is the recorded-settlement check, which finds nothing here.
    events.findFirst
      .mockResolvedValueOnce(owed)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(replay);
    // A retry without an explicit date keeps its original date even after midnight.
    await expect(changeProviderRefund(db, scope, input, pin)).resolves.toStrictEqual(replay);
    const conflict = {
      code: 'CONFLICT',
      message: 'This command or decision already has a result.',
    };
    // P29: the second lookup is the recorded-settlement check, which finds nothing here.
    events.findFirst
      .mockResolvedValueOnce(owed)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(replay);
    await expect(
      changeProviderRefund(db, scope, { ...input, settledOn: '2026-11-19' }, pin)
    ).rejects.toMatchObject(conflict);
    // P29: the second lookup is the recorded-settlement check, which finds nothing here.
    events.findFirst
      .mockResolvedValueOnce(owed)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(replay);
    await expect(
      changeProviderRefund(db, scope, { ...input, reason: 'Different statement' }, pin)
    ).rejects.toMatchObject(conflict);
    events.findUnique.mockResolvedValue(replay);
    await expect(
      changeProviderRefund(db, scope, { ...input, commandKey: 'fork' }, pin)
    ).rejects.toMatchObject(conflict);
    expect(events.create).not.toHaveBeenCalled();
    expect(audit.create).not.toHaveBeenCalled();
    expect(dependencies.post).not.toHaveBeenCalled();
  });

  it.each([
    ['already owed', {}, 'OWED'],
    ['cancelled tender refund', { kind: 'DECLINED', refundId: 'tender-refund' }, 'OWED'],
    ['previously settled', { kind: 'SETTLED' }, 'DECLINED'],
    ['confirmed reviewed charge', { terminalConfirmed: true }, 'DECLINED'],
  ] satisfies [string, Partial<PharmacyTerminalRefundEvent>, Change['kind']][])(
    'refuses a decision in conflict with %s',
    async (_, values, kind) => {
      const { db, events } = harness({ ...owed, ...values });
      await expect(
        changeProviderRefund(db, scope, { ...settlement, kind }, pin)
      ).rejects.toMatchObject(transitionConflict);
      expect(events.create).not.toHaveBeenCalled();
    }
  );

  it('refuses to settle a zero remaining obligation', async () => {
    const { db, events } = harness({ ...owed, remainingMinor: 0 });
    await expect(changeProviderRefund(db, scope, settlement, pin)).rejects.toMatchObject(
      amountConflict
    );
    expect(events.create).not.toHaveBeenCalled();
  });

  it.each([
    ['correcting to declined', { kind: 'DECLINED' }, {}, {}],
    [
      'a known approval',
      { kind: 'OWED' },
      { kind: 'DECLINED', journalId: null },
      { approvedAmountMinor: 1251 },
    ],
    ['a previously journaled amount', { kind: 'OWED' }, { kind: 'DECLINED' }, {}],
  ] satisfies [
    string,
    Partial<Change>,
    Partial<PharmacyTerminalRefundEvent>,
    Partial<CardTerminalAttempt>,
  ][])('does not change a recorded amount when %s', async (_, input, previous, row) => {
    const { db, events } = harness({ ...owed, ...previous }, { ...attempt, ...row });
    await expect(
      changeProviderRefund(db, scope, { ...settlement, ...input, verifiedAmountMinor: 1250 }, pin)
    ).rejects.toMatchObject(amountConflict);
    expect(events.create).not.toHaveBeenCalled();
  });

  it('corrects an unbooked no-charge review using the verified amount exactly', async () => {
    const { db } = harness({ ...owed, kind: 'DECLINED', journalId: null, remainingMinor: 0 });
    await expect(
      changeProviderRefund(
        db,
        scope,
        { ...settlement, kind: 'OWED', verifiedAmountMinor: 417 },
        pin
      )
    ).resolves.toMatchObject({
      previousId: owed.id,
      kind: 'OWED',
      amountMinor: 417,
      remainingMinor: 417,
      journalId: 'journal-posted',
    });
  });

  it('refuses a slip the claim reports as held by another terminal charge', async () => {
    // P29: the slip claim replaced the separate attempt and refund-event lookups.
    const { db, events, claim } = harness({ ...owed, kind: 'DECLINED', journalId: null });
    claim.mockResolvedValue([{ claimed: false }]);
    await expect(
      changeProviderRefund(db, scope, { ...settlement, kind: 'OWED' }, pin)
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Another terminal charge already uses this slip reference.',
    });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(events.create).not.toHaveBeenCalled();
    expect(dependencies.post).not.toHaveBeenCalled();
  });
});

describe('historical reviews and refund projections', () => {
  it('does not materialize a missing attempt or one without a resolver', async () => {
    const { db, attempts, events } = harness();
    attempts.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...attempt, resolvedById: null });
    for (let retry = 0; retry < 2; retry++) {
      await expect(loadOriginalReview(db, scope, attempt.id)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
    expect(events.findFirst).not.toHaveBeenCalled();
    expect(events.create).not.toHaveBeenCalled();
  });

  it('returns an existing original review without booking again', async () => {
    const { db, attempts, audit, events } = harness();
    attempts.findFirst.mockResolvedValue(attempt);
    await expect(loadOriginalReview(db, scope, attempt.id)).resolves.toEqual(owed);
    expect(audit.findFirst).not.toHaveBeenCalled();
    expect(events.create).not.toHaveBeenCalled();
    expect(dependencies.post).not.toHaveBeenCalled();
  });

  it.each([
    [null, 'REVERSED', true],
    [{ providerRef: null }, 'REVERSED', false],
    [{ providerRef: 'opaque' }, 'REVERSED', true],
    [{ providerRef: 'opaque' }, 'DECLINED', false],
  ] as const)(
    'rehydrates historical evidence %j in status %s (confirmed=%s)',
    async (metadata, status, terminalConfirmed) => {
      const { db, attempts, audit, events, user } = harness();
      attempts.findFirst.mockResolvedValue({ ...attempt, status });
      events.findFirst.mockResolvedValue(null);
      audit.findFirst.mockResolvedValue({ metadata });
      await expect(loadOriginalReview(db, scope, attempt.id)).resolves.toMatchObject({
        id: owed.id,
        terminalConfirmed,
        ownerAuthority: true,
        roleIdentity: null,
        roleRules: [],
      });
      expect(user).not.toHaveBeenCalled();
    }
  );

  it('filters out discharged obligations from the raw projection', async () => {
    const { db, raw } = harness();
    const open = { id: 'open', remainingMinor: 1 };
    raw.mockResolvedValue([open, { id: 'closed', remainingMinor: 0 }]);
    await expect(outstandingProviderRefunds(db, scope)).resolves.toEqual([open]);
    expect(raw.mock.calls[0]?.slice(1)).toEqual([scope.organizationId, scope.branchId]);
  });

  it('skips empty refunds and returns unique declined tender refund IDs in scope', async () => {
    const { db, events } = harness();
    await expect(reversedTenderRefundIds(db, scope, [])).resolves.toEqual(new Set());
    expect(events.findMany).not.toHaveBeenCalled();
    events.findMany.mockResolvedValue([{ refundId: 'cancelled' }, { refundId: 'cancelled' }]);
    await expect(
      reversedTenderRefundIds(db, scope, [{ id: 'cancelled' }, { id: 'kept' }])
    ).resolves.toEqual(new Set(['cancelled']));
    expect(events.findMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        kind: 'DECLINED',
        refundId: { in: ['cancelled', 'kept'] },
      },
      select: { refundId: true },
    });
  });

  it('requests currently eligible refund-correction reviewers', async () => {
    const { db } = harness();
    const reviewers = [{ id: 'eligible-witness', name: 'Synthetic Reviewer' }];
    dependencies.reviewers.mockResolvedValue(reviewers);
    await expect(otherRefundCorrectionApprovers(db, scope)).resolves.toEqual(reviewers);
    expect(dependencies.reviewers).toHaveBeenCalledExactlyOnceWith(db, scope, now, {
      gate: 'refund-correction',
    });
  });

  it('uses the requested organization timezone on either side of UTC midnight', async () => {
    const { db, organization } = harness();
    await expect(refundCalendarDay(db, scope.organizationId)).resolves.toBe('2026-11-19');
    vi.setSystemTime(new Date('2026-11-19T03:00:00Z'));
    organization.mockResolvedValue({ timezone: 'America/New_York' });
    await expect(refundCalendarDay(db, 'other-business')).resolves.toBe('2026-11-18');
    expect(organization).toHaveBeenLastCalledWith({
      where: { id: 'other-business' },
      select: { timezone: true },
    });
    organization.mockRejectedValue(new Error('unknown organization'));
    await expect(refundCalendarDay(db, 'missing-business')).rejects.toThrow('unknown organization');
  });
});

describe('mayCorrectRole', () => {
  it('requires a strictly broader distinct role without new denies', () => {
    const original = { ...authority, roleRules: ['ALLOW:finance:read', 'DENY:finance:write'] };
    const candidate = { ...original, roleIdentity: 'other-role' };
    expect(mayCorrectRole(candidate, original)).toBe(false);
    expect(
      mayCorrectRole(
        { ...candidate, roleRules: ['ALLOW:finance:*', 'DENY:finance:write'] },
        original
      )
    ).toBe(true);
    expect(
      mayCorrectRole(
        { ...candidate, roleRules: ['ALLOW:finance:*', 'DENY:finance:write', 'DENY:finance:read'] },
        original
      )
    ).toBe(false);
    expect(mayCorrectRole(candidate, { ...original, roleRules: [] })).toBe(false);
    expect(mayCorrectRole(candidate, { ...original, roleIdentity: null })).toBe(false);
    expect(
      mayCorrectRole({ ...candidate, ownerAuthority: true }, { ...original, roleIdentity: null })
    ).toBe(true);
  });
});
