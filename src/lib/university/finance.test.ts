import { readFileSync } from 'node:fs';
import { universityTestDatabase } from '../../../tests/helpers/university-database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  calculateFeeRefund,
  financeOffice,
  hecTuitionRefundPercent,
  issueStudentCharge,
  importOpeningBatch,
  importStudentOpeningBalance,
  normalizePakistanIban,
  parsePkr,
  readStudentFinance,
} from './finance';
import type { UniversityContext } from './office-types';
import { findRecordOptions } from './record-options';
import { receiptKey, rowSelection } from './register';

describe('Pakistan university fees', () => {
  it.each([
    [1, 100],
    [10, 100],
    [11, 80],
    [15, 80],
    [16, 60],
    [20, 60],
    [21, 50],
    [30, 50],
    [31, 0],
  ])('calendar day %i gives %i percent', (day, expected) => {
    expect(hecTuitionRefundPercent('2024-03-01', `2024-03-${String(day).padStart(2, '0')}`)).toBe(
      expected
    );
  });
  it('distinguishes fee heads, documented use and nonresident policy', () => {
    const base = {
      paidPaisa: 10001,
      commencementDate: '2024-03-01',
      requestDate: '2024-03-11',
      domestic: true,
      disciplinary: false,
    };
    expect(calculateFeeRefund({ ...base, feeHead: 'TUITION' })).toBe(8001);
    expect(calculateFeeRefund({ ...base, feeHead: 'ADMISSION' })).toBe(0);
    expect(calculateFeeRefund({ ...base, feeHead: 'EXAM' })).toBe(10001);
    expect(
      calculateFeeRefund({ ...base, feeHead: 'DEPOSIT', damagePaisa: 500, disciplinary: true })
    ).toBe(9501);
    expect(calculateFeeRefund({ ...base, feeHead: 'LAB', usedDays: 1, totalDays: 2 })).toBe(5001);
    expect(() =>
      calculateFeeRefund({ ...base, feeHead: 'LAB', usedDays: 11, totalDays: 10 })
    ).toThrow();
    expect(() => calculateFeeRefund({ ...base, feeHead: 'TUITION', domestic: false })).toThrow();
    expect(
      calculateFeeRefund({
        ...base,
        feeHead: 'TUITION',
        domestic: false,
        institutionPaisa: 9000,
        policyReference: 'Intl 2024',
      })
    ).toBe(9000);
  });
  it('validates currency and PK IBAN in exact units', () => {
    expect(parsePkr('10000.09')).toBe(1000009);
    expect(() => parsePkr('1.001')).toThrow();
    expect(() => parsePkr('1e2')).toThrow();
    expect(normalizePakistanIban('PK36 SCBL 0000 0011 2345 6702')).toBe('PK36SCBL0000001123456702');
    expect(() => normalizePakistanIban('PK36SCBL0000001123456703')).toThrow();
  });
});

describe('student finance database contract', () => {
  let pg: ReturnType<typeof universityTestDatabase>;
  beforeAll(async () => {
    pg = universityTestDatabase();
    await pg.exec(`CREATE TABLE organizations(id text PRIMARY KEY);
      CREATE TABLE users("organizationId" text,id text, PRIMARY KEY("organizationId",id));
      CREATE TABLE university_people(organization_id text NOT NULL,id text NOT NULL,nationality text NOT NULL,full_name text DEFAULT 'Student',PRIMARY KEY(organization_id,id));
      INSERT INTO organizations VALUES ('uni-pk'),('other');
      INSERT INTO university_people VALUES ('uni-pk','student','Pakistan'),('uni-pk','receipt-student','Pakistan'),('other','student','Pakistan');`);
    for (const folder of [
      '20270111000100_university_events',
      '20270111000500_university_academics',
      '20270111000600_university_finance',
      '20270111000700_university_services',
      '20270111001000_university_academic_support',
      '20270111002200_university_teaching',
      '20270111002300_university_operations',
    ]) {
      await pg.exec(readFileSync(`prisma/migrations/${folder}/migration.sql`, 'utf8'));
    }
    await pg.exec(
      'CREATE ROLE test_finance; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO test_finance'
    );
  }, 30000);
  afterAll(async () => {
    await pg?.close();
  });
  async function tenant<T>(
    run: (ctx: UniversityContext) => Promise<T>,
    role = 'university-bursar',
    user = 'maker',
    organizationId = 'uni-pk'
  ) {
    return pg.transaction(async (tx) => {
      await tx.exec('SET LOCAL ROLE test_finance');
      await tx.query("SELECT set_config('app.current_organization_id',$1,true)", [organizationId]);
      function command(parts: TemplateStringsArray) {
        return parts.reduce((sql, text, i) => sql + (i ? '$' + String(i) : '') + text, '');
      }
      const db = {
        $queryRaw: async (parts: TemplateStringsArray, ...values: unknown[]) =>
          (await tx.query(command(parts), values)).rows,
        $executeRaw: async (parts: TemplateStringsArray, ...values: unknown[]) =>
          (await tx.query(command(parts), values)).affectedRows,
      } as unknown as ScopedDb;
      return run({
        db,
        roleKey: role,
        admin: false,
        organizationId,
        userId: user,
        entitlements: {
          organizationId,
          vertical: 'UNIVERSITY',
          seatLimit: 20,
          activeSeats: 2,
          enabledModules: ['university-finance', 'university-core', 'university-academics'],
          modules: [],
          limits: {},
        },
      });
    });
  }
  function action(
    name: string,
    input: Record<string, string>,
    approver = false,
    user = approver ? 'checker' : 'maker'
  ) {
    return tenant(
      (ctx) => financeOffice.actions.find((a) => a.key === name)!.run(ctx, input),
      approver ? 'university-finance-approver' : 'university-bursar',
      user
    );
  }

  it('keeps the selected bank identity through register, picker, matching and settlement', async () => {
    const shared = {
      reference: 'MISSING',
      transactionId: '000219',
      amount: '180.25',
      valueDate: '2025-09-01',
    };
    const first = 'Atlas / Demo',
      second = 'Beacon "Demo"';
    for (const provider of [first, second]) await action('receipt', { ...shared, provider });
    const rows = await tenant((ctx) => financeOffice.read(ctx));
    const receipts = rows.filter(
      (r) => r.category === 'Bank receipt' && r.transaction_id === shared.transactionId
    );
    const options = await tenant((ctx) => findRecordOptions(ctx, 'receipt', shared.transactionId));
    expect(receipts).toHaveLength(2);
    expect(options.map((o) => o.value)).toEqual([
      receiptKey(first, shared.transactionId),
      receiptKey(second, shared.transactionId),
    ]);
    for (const row of receipts) {
      const choice = options.find((o) => o.label.startsWith(String(row.provider)))!;
      expect(rowSelection('finance', row)).toEqual({ receiptKey: choice.value });
    }
    const selection = { receiptKey: options[1].value };
    await expect(
      action('return-unmatched', { ...selection, provider: first, payout: 'P' }, true)
    ).rejects.toThrow('matching bank');
    await expect(
      action('match-receipt', { receiptKey: '000219', reference: 'FEE-A' })
    ).rejects.toThrow('Choose');
    await tenant((ctx) =>
      issueStudentCharge(ctx, {
        personId: 'receipt-student',
        feeHead: 'EXAM',
        reference: 'FEE-A',
        amountPaisa: 18025,
        commencementDate: '2025-09-01',
        dueDate: '2025-09-02',
      })
    );
    await action('match-receipt', { ...selection, reference: 'FEE-A' });
    await action('settle', {
      ...selection,
      amount: shared.amount,
      date: shared.valueDate,
      settlement: 'P-1',
    });
    const result = await tenant(
      (ctx) =>
        ctx.db
          .$queryRaw`SELECT provider,status FROM university_bank_receipts WHERE transaction_id='000219' ORDER BY provider`
    );
    expect(result).toEqual([
      { provider: first, status: 'UNMATCHED' },
      { provider: second, status: 'SETTLED' },
    ]);
    await action('return-unmatched', { receiptKey: options[0].value, payout: 'P-2' }, true);
  });

  it.each([false, true])(
    'simulates accepted bank lines in file order, including replays (reverse=%s)',
    async (reverse) => {
      const reference = reverse ? 'B-REV' : 'B-NORM';
      const provider = 'Bank ' + reference;
      const lines = [
        'large,' + reference + ',1500.00,2025-09-01',
        'exact,' + reference + ',1200.25,2025-09-01',
      ];
      if (reverse) lines.reverse();
      const batch = {
        provider,
        lines: ['transactionId,reference,amount,valueDate', ...lines].join('\n'),
      };
      await tenant((ctx) =>
        issueStudentCharge(ctx, {
          personId: 'receipt-student',
          reference,
          feeHead: 'EXAM',
          amountPaisa: 120025,
          commencementDate: '2025-09-01',
          dueDate: '2025-09-02',
        })
      );
      const preview = () =>
        action('preview-statement', batch) as Promise<{ previewToken?: string; status: string }[]>;
      const rows = await preview();
      expect(rows.map((r) => r.status)).toEqual(
        reverse ? ['READY', 'REVIEW'] : ['REVIEW', 'READY']
      );
      const previewToken = rows[0].previewToken!;
      expect(previewToken).toHaveLength(64);
      expect(await action('statement', { ...batch, previewToken })).toMatchObject({
        count: 2,
        unmatched: 1,
      });
      const replay = await preview();
      expect(replay.map((r) => r.status)).toEqual(
        reverse ? ['POSTED', 'REVIEW'] : ['REVIEW', 'POSTED']
      );
      await action('statement', { ...batch, previewToken: replay[0].previewToken! });
      const balances = await tenant((ctx) =>
        readStudentFinance(ctx.db, ctx.organizationId, 'receipt-student')
      );
      expect(balances.find((a) => a.reference === reference)).toMatchObject({
        paidPaisa: 120025,
        balancePaisa: 0,
      });
    }
  );
  it('rechecks unmatched receipts and rejects stale previews even if the line still fits', async () => {
    const ref = 'LATE-CHARGE';
    const batch = {
      provider: 'Bank late',
      lines:
        'transactionId,reference,amount,valueDate\n001,LATE-CHARGE,4,2025-10-01\n002,LATE-CHARGE,7,2025-10-01',
    };
    await action('statement', batch);
    await tenant((ctx) =>
      issueStudentCharge(ctx, {
        personId: 'receipt-student',
        reference: ref,
        feeHead: 'EXAM',
        amountPaisa: 1000,
        commencementDate: '2025-10-01',
        dueDate: '2025-10-02',
      })
    );
    const rows = (await action('preview-statement', batch)) as {
      previewToken: string;
      status: string;
    }[];
    expect(rows.map((r) => r.status)).toEqual(['READY', 'REVIEW']);
    await action('scholarship', { reference: ref, amount: '1', award: 'CHANGE' });
    await expect(
      action('statement', { ...batch, previewToken: rows[0].previewToken })
    ).rejects.toThrow('Preview again');
    const balances = await tenant((ctx) =>
      readStudentFinance(ctx.db, ctx.organizationId, 'receipt-student')
    );
    expect(balances.find((a) => a.reference === ref)).toMatchObject({
      balancePaisa: 900,
      paidPaisa: 0,
    });
    await expect(
      action('preview-statement', { ...batch, lines: batch.lines.replace(',4,', ',5,') })
    ).resolves.toMatchObject([{ status: 'CONFLICT' }, { status: 'READY' }]);
  });
  it('reconciles a replayed tuition receipt and a separately approved refund', async () => {
    const charge = {
      personId: 'student',
      reference: 'PK-2024-1',
      feeHead: 'TUITION',
      amountPaisa: 100_000,
      commencementDate: '2024-03-01',
      dueDate: '2024-03-15',
    };
    await tenant((ctx) => issueStudentCharge(ctx, charge));
    await tenant((ctx) => issueStudentCharge(ctx, charge));
    await expect(
      tenant((ctx) => issueStudentCharge(ctx, { ...charge, amountPaisa: 1200 }))
    ).rejects.toThrow('already used');
    const receipt = {
      reference: 'wrong-ref',
      provider: 'Bank A',
      transactionId: '001',
      amount: '1000',
      valueDate: '2024-03-01',
    };
    await expect(action('receipt', receipt)).resolves.toMatchObject({ status: 'UNMATCHED' });
    await expect(
      action('match-receipt', { ...receipt, reference: charge.reference })
    ).resolves.toMatchObject({ status: 'POSTED' });
    await expect(action('receipt', receipt)).resolves.toMatchObject({ status: 'POSTED' });
    await expect(action('receipt', { ...receipt, amount: '1001' })).rejects.toThrow('conflicting');
    await action('settle', { ...receipt, date: '2024-03-02', settlement: 'settle-01' });
    await expect(
      action('request-refund', {
        requestId: 'R-1',
        reference: charge.reference,
        date: '2024-03-11',
        evidence: 'withdrawal-123',
        beneficiary: 'parent',
        reason: 'WITHDRAWAL',
      })
    ).resolves.toMatchObject({ amountPaisa: 80000 });
    await expect(
      action('decide-refund', { requestId: 'R-1', decision: 'APPROVED' }, true, 'maker')
    ).rejects.toThrow('different');
    await action('decide-refund', { requestId: 'R-1', decision: 'APPROVED' }, true);
    await action('disburse', { requestId: 'R-1', payout: 'payout-1' });
    await action('disburse', { requestId: 'R-1', payout: 'payout-1' });
    await expect(
      tenant((ctx) => readStudentFinance(ctx.db, 'uni-pk', 'student'))
    ).resolves.toMatchObject([{ balancePaisa: 0, paidPaisa: 100000, refundPaisa: 80000 }]);
    await expect(
      tenant(
        (ctx) => readStudentFinance(ctx.db, 'uni-pk', 'student'),
        'university-bursar',
        'other',
        'other'
      )
    ).resolves.toEqual([]);
    await action(
      'acknowledge-gl',
      { entry: 'charge/PK-2024-1', amount: '1000', journal: 'J-01' },
      true
    );
    await expect(
      action('acknowledge-gl', { entry: 'charge/PK-2024-1', amount: '1000', journal: 'J-02' }, true)
    ).rejects.toThrow('different');
    await expect(
      action('reverse', { entry: 'bank/Bank%20A/001', evidence: 'reviewed' }, true)
    ).rejects.toThrow('refund');
    await action('close', { month: '2024-03' }, true);
    await expect(
      tenant(
        (ctx) => ctx.db
          .$executeRaw`INSERT INTO university_finance_entries (organization_id,entry_key,reference,kind,debit_account,credit_account,amount_paisa,actor_id,reason,posting_date)
      VALUES ('uni-pk','closed-entry','PK-2024-1','CHARGE','A','B',100,'maker','invalid','2024-03-01')`
      )
    ).rejects.toThrow('closed');
  }, 30000);
  it('carries paid tuition to a later term exactly once and excludes a completed bank return from close', async () => {
    const common = { personId: 'student', feeHead: 'TUITION', amountPaisa: 50000 };
    await tenant((ctx) =>
      issueStudentCharge(ctx, {
        ...common,
        reference: 'OLD',
        commencementDate: '2024-04-01',
        dueDate: '2024-04-01',
      })
    );
    await tenant((ctx) =>
      issueStudentCharge(ctx, {
        ...common,
        reference: 'NEW',
        commencementDate: '2024-10-01',
        dueDate: '2024-10-01',
      })
    );
    await action('receipt', {
      provider: 'HBL',
      transactionId: 'XYZ1',
      reference: 'OLD',
      amount: '500',
      valueDate: '2024-04-02',
    });
    const carry = {
      transferId: 'deferral-4',
      reference: 'OLD',
      target: 'NEW',
      amount: '500',
      date: '2024-04-20',
      transferType: 'POSTPONEMENT',
      evidence: 'registrar-17',
    };
    await expect(action('transfer-fee', carry, true)).rejects.toThrow('medical');
    await action('transfer-fee', { ...carry, transferType: 'MEDICAL_POSTPONEMENT' }, true);
    await action('transfer-fee', { ...carry, transferType: 'MEDICAL_POSTPONEMENT' }, true);
    const accounts = await tenant((ctx) => readStudentFinance(ctx.db, 'uni-pk', 'student'));
    expect(accounts.find((a) => a.reference === 'OLD')).toMatchObject({
      balancePaisa: 0,
      paidPaisa: 0,
    });
    expect(accounts.find((a) => a.reference === 'NEW')).toMatchObject({
      balancePaisa: 0,
      paidPaisa: 50000,
    });
    await expect(
      action('reverse', { entry: 'bank/HBL/XYZ1', evidence: 'bank return' }, true)
    ).rejects.toThrow('transferred');
    const unmatched = {
      provider: 'HBL',
      transactionId: 'wrong',
      reference: 'MISSING',
      amount: '10',
      valueDate: '2024-05-01',
    };
    await action('receipt', unmatched);
    await expect(action('close', { month: '2024-05' }, true)).rejects.toThrow('Reconcile');
    await action('return-unmatched', { ...unmatched, payout: 'confirmed return' }, true);
    await action('close', { month: '2024-05' }, true);
  }, 30000);
  it('reconciles migrated credit without duplicating revenue or bank receipts', async () => {
    const credit = {
      personId: 'student',
      reference: 'legacy-credit',
      balancePaisa: -2000,
      asOf: '2024-06-30',
      evidence: 'trial-balance-17',
    };
    await tenant((ctx) => importStudentOpeningBalance(ctx, credit));
    await tenant((ctx) => importStudentOpeningBalance(ctx, credit));
    await expect(
      tenant((ctx) => importStudentOpeningBalance(ctx, { ...credit, balancePaisa: 2000 }))
    ).rejects.toThrow('different');
    const charge = {
      personId: 'student',
      reference: 'credit-target',
      feeHead: 'EXAM',
      amountPaisa: 3000,
      commencementDate: '2024-07-01',
      dueDate: '2024-07-15',
    };
    await tenant((ctx) => issueStudentCharge(ctx, charge));
    const allocate = {
      transferId: 'allocation-1',
      reference: credit.reference,
      target: charge.reference,
      amount: '20',
      evidence: 'opening deposit',
    };
    await action('apply-opening-credit', allocate, true);
    await action('apply-opening-credit', allocate, true);
    const balances = await tenant((ctx) => readStudentFinance(ctx.db, 'uni-pk', 'student'));
    expect(balances.find((a) => a.reference === charge.reference)).toMatchObject({
      balancePaisa: 1000,
      paidPaisa: 2000,
    });
    expect(balances.find((a) => a.reference === credit.reference)).toMatchObject({
      balancePaisa: 0,
      paidPaisa: 0,
    });
  }, 30000);

  it('publishes both opening signs atomically with corresponding ledger events', async () => {
    const source = { personId: 'student', asOf: '2024-04-30', evidence: 'historical register' };
    const balances = [
      { ...source, reference: 'batch-1', balancePaisa: 121 },
      { ...source, reference: 'batch-2', balancePaisa: -98 },
    ];
    await tenant((ctx) => importOpeningBatch(ctx, balances));
    await expect(
      tenant((ctx) =>
        importOpeningBatch(ctx, [{ ...balances[0], reference: 'batch-0' }, balances[1]])
      )
    ).rejects.toThrow();
    const posted = await tenant(
      (ctx) => ctx.db
        .$queryRaw`SELECT c.reference,e.payload->>'kind' AS kind,e.payload->>'amountPaisa' AS amount
        FROM university_challans c LEFT JOIN university_events e
          ON e.organization_id=c.organization_id AND e.source_key='opening/'||c.reference AND e.kind='finance.posted'
        WHERE c.reference LIKE 'batch-%' ORDER BY c.reference`
    );
    expect(posted).toEqual([
      { reference: 'batch-1', kind: 'OPENING_DEBIT', amount: '121' },
      { reference: 'batch-2', kind: 'OPENING_CREDIT', amount: '98' },
    ]);
  });

  it('previews a bank CSV, rejects duplicate transaction references and refuses closed value dates', async () => {
    const input = {
      provider: 'Bank B',
      lines: 'transactionId,reference,amount,valueDate\n"000,2",unknown,100.01,2024-06-30',
    };
    expect(await action('preview-statement', input)).toMatchObject([
      { transaction: '000,2', status: 'REVIEW' },
    ]);
    await expect(
      action('statement', { ...input, lines: input.lines + '\n"000,2",other,500,2024-06-30' })
    ).rejects.toThrow('Duplicate');
    expect(await action('statement', input)).toMatchObject({ count: 1, unmatched: 1 });
    await action(
      'return-unmatched',
      { provider: 'Bank B', transactionId: '000,2', payout: 'RETURN-2' },
      true
    );
    await action('close', { month: '2024-06' }, true);
    await expect(action('statement', input)).resolves.toMatchObject({ count: 1, unmatched: 0 });
    await expect(
      action('statement', { ...input, lines: input.lines.replace('000,2', '000,3') })
    ).rejects.toThrow('closed');
  });
  it('assesses actual enrollment, splits odd paisa, adjusts once, and carries credit to a different installment', async () => {
    await pg.exec(`
    INSERT INTO users VALUES('uni-pk','teacher');
    INSERT INTO university_people VALUES('uni-pk','learner','Pakistan','Learner');
    INSERT INTO university_campuses VALUES('uni-pk','camp','Campus','HEC');
    INSERT INTO university_programs(organization_id,id,campus_id,name,code,pqr_reference,accreditation_reference,valid_from,valid_to)
      VALUES('uni-pk','degree','camp','Law','LLB','PQR','ACC','2020-01-01','2099-01-01');
    INSERT INTO university_intakes(organization_id,id,program_id,label,curriculum_version,required_credits,pass_mark,capacity,opens_on,closes_on,starts_on,status)
      VALUES('uni-pk','intake','degree','Spring','1',4,50,100,'2024-01-01','2024-02-01','2024-03-01','APPROVED');
    INSERT INTO university_terms(organization_id,term,starts_on,ends_on,register_from,register_until,drop_until,max_credits)
      VALUES('uni-pk','Spring','2024-03-01','2024-06-01','2024-02-01','2024-03-05','2024-03-30',10);
    INSERT INTO university_applications(organization_id,person_id,intake_id) VALUES('uni-pk','learner','intake');
    INSERT INTO university_student_programs(organization_id,person_id,intake_id) VALUES('uni-pk','learner','intake');
    INSERT INTO university_courses VALUES('uni-pk','course','intake','LLB1','Intro',3,true),('uni-pk','course2','intake','LLB2','Advanced',1,true);
    INSERT INTO university_sections VALUES('uni-pk','s1','intake','course','teacher','Spring','A','R-1',1,540,600,100),
    ('uni-pk','s2','intake','course2','teacher','Spring','B','R-2',1,601,660,100);
    INSERT INTO university_enrollments(organization_id,person_id,section_id,status) VALUES ('uni-pk','learner','s1','ENROLLED'), ('uni-pk','learner','s2','WAITLISTED');`);
    const base = { intakeId: 'intake', term: 'Spring' };
    await action(
      'term-fees',
      { ...base, fixed: '0.01', perCredit: '100', dates: '2024-03-01,2024-04-01' },
      true
    );
    expect(await action('preview-assessment', base)).toMatchObject({
      pending: 2,
      batchCount: 2,
      priorPaisa: 0,
      assessedPaisa: 30001,
      differencePaisa: 30001,
      changes: [
        {
          installment: 1,
          priorPaisa: 0,
          assessedPaisa: 15001,
          differencePaisa: 15001,
          due: '2024-03-01',
        },
        {
          installment: 2,
          priorPaisa: 0,
          assessedPaisa: 15000,
          differencePaisa: 15000,
          due: '2024-04-01',
        },
      ],
    });
    expect(await action('assess-term', base)).toMatchObject({ posted: 2, remaining: 0 });
    expect(await action('assess-term', base)).toMatchObject({ posted: 0 });
    const balances = () =>
      tenant((ctx) => readStudentFinance(ctx.db, ctx.organizationId, 'learner'));
    const [second, first] = await balances();
    expect(first).toMatchObject({ term: 'Spring', installment: 1, amountPaisa: 15001 });
    expect(second).toMatchObject({ installment: 2, amountPaisa: 15000 });
    await action('scholarship', { reference: second.reference, amount: '10', award: 'STEM' });
    await action('receipt', {
      provider: 'B',
      transactionId: '01',
      reference: first.reference,
      valueDate: '2025-03-02',
      amount: '150.01',
    });
    await tenant(
      (ctx) =>
        ctx.db
          .$executeRaw`UPDATE university_enrollments SET status='ENROLLED' WHERE section_id='s2'`
    );
    expect(await action('assess-term', base)).toMatchObject({ posted: 2 });
    await tenant(
      (ctx) =>
        ctx.db
          .$executeRaw`UPDATE university_enrollments SET status='WITHDRAWN' WHERE section_id='s1'`
    );
    expect(await action('assess-term', base)).toMatchObject({ posted: 2 });
    expect(await action('assess-term', base)).toMatchObject({ posted: 0 });
    expect(await balances()).toMatchObject([{ balancePaisa: 4000 }, { balancePaisa: -10000 }]);
    const transfer = {
      reference: first.reference,
      target: second.reference,
      amount: '40',
      transferId: 'AA',
      transferType: 'ADD_DROP',
      evidence: 'Dropped',
      date: '2024-03-10',
    };
    await action('transfer-fee', transfer, true);
    await action('transfer-fee', transfer, true);
    expect(await balances()).toMatchObject([{ balancePaisa: 0 }, { balancePaisa: -6000 }]);
    expect(await action('student-statement', { personId: 'learner' })).toMatchObject({
      csv: expect.stringContaining('-60.00'),
    });
    expect(await action('reconciliation', { queue: 'Receivables' })).toContainEqual(
      expect.objectContaining({ reference: first.reference, age: 'Credit' })
    );
    expect(await tenant((ctx) => financeOffice.read(ctx))).toContainEqual(
      expect.objectContaining({ category: 'Term tuition' })
    );
  }, 30000);
});
