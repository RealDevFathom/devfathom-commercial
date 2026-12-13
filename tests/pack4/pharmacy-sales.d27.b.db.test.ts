// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { currentPharmacyBusinessDate } from '@/lib/pharmacy/business-day-clock';
import { paymentSandboxAdmitted } from '@/lib/pharmacy/payment-sandbox-admission';
import { issueLoyaltyCard } from '@/lib/pharmacy/loyalty-card';
import * as refundApproval from '@/lib/pharmacy/refund-authorization';
import * as tenant from '@/lib/tenancy/scoped-db';
import * as messages from '@/lib/pharmacy/hosted-receipt-service';
import { MockWhatsAppProvider, readWhatsAppConfig } from '@/lib/pharmacy/whatsapp/provider';
import { salesInputs } from './pharmacy-sales.d27.a';
import {
  call,
  databaseUrl,
  home,
  org,
  outcome,
  owner,
  request,
  requestId,
  staff,
  verifyRoles,
  stock,
  openTill,
  payer,
  credential,
} from './pharmacy-sales.d27.b';
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));
const scope = { organizationId: org, branchId: home, actorId: staff };
const saleId = home + '_sale';
const deviceId = 'd27-till';
const inputs = salesInputs(home, saleId, requestId);

describe.skipIf(!databaseUrl)('D27 pharmacy sales retries', () => {
  beforeAll(verifyRoles);
  it.each([
    'saveManualPaymentSettings',
    'saveKhataReminderSettings',
    'saveDiscountPolicy',
    'counterSaveReceiptFormat',
    'saveDayEndHour',
  ] as const)('%s changes the branch once for the same revision', async (name) => {
    await request(owner, async (db, api) => {
      const branch = () => db.pharmacyBranch.findUniqueOrThrow({ where: { id: home } });
      const before = await branch();
      await expect(call(api, name, home)).resolves.toMatchObject({ revision: 1 });
      const first = await branch();
      expect(first).not.toEqual(before);
      await expect(call(api, name, home)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(await branch()).toEqual(first);
    });
  });

  it('opens, hands over and closes one drawer across repeated submissions', async () => {
    await request(
      staff,
      async (db, api) => {
        const { drawer, input } = await openTill(db, api);
        await expect(api.openDrawer(input)).rejects.toThrow('OPEN_DRAWER');
        expect(await db.pharmacyDrawerSession.count({ where: { branchId: home } })).toBe(1);
        const handover = {
          ...inputs.handoverDrawer,
          drawerSessionId: drawer.id,
          toCashierId: owner,
        };
        await api.handoverDrawer(handover);
        await expect(api.handoverDrawer(handover)).resolves.toMatchObject({ handover: null });
        expect(
          await db.pharmacyDrawerHandover.count({ where: { drawerSessionId: drawer.id } })
        ).toBe(1);
        const close = { ...inputs.closeDrawer, drawerSessionId: drawer.id, countedCashMinor: 100 };
        await api.closeDrawer(close);
        await expect(api.closeDrawer(close)).rejects.toThrow('DRAWER_NOT_OPEN');
        expect(
          await db.pharmacyDrawerMovement.count({
            where: { drawerSessionId: drawer.id, kind: 'CLOSING_COUNT' },
          })
        ).toBe(1);
      },
      false,
      true
    ); // a branch that cannot sell cannot open a drawer, so it is licensed
  });

  it('posts one khata payment, settlement and receipt for a repeated key', async () => {
    await request(staff, async (db, api) => {
      const businessDate = await currentPharmacyBusinessDate(db, scope);
      await db.$queryRaw`SELECT set_config('app.current_branch_id', ${home}, true)`;
      const customer = await payer(db);
      const account = await db.pharmacyFamilyAccount.create({
        data: { branchId: home, payerCustomerId: customer.id, displayName: 'D27 family' },
      });
      const member = await db.pharmacyFamilyMember.create({
        data: { branchId: home, customerId: customer.id, familyAccountId: account.id },
      });
      await db.pharmacyKhataEvent.create({
        data: {
          branchId: home,
          familyAccountId: account.id,
          memberId: member.id,
          kind: 'CHARGE',
          amountMinor: 200,
          actorId: staff,
          occurredAt: new Date('2025-01-01'),
          dueAt: new Date('2025-02-01'),
        },
      });
      const payment = {
        ...inputs.recordKhataPayment,
        businessDate,
        tender: 'RAAST' as const,
        familyAccountId: account.id,
        payerReference: '000000',
      };
      const first = await api.recordKhataPayment(payment);
      expect(first).toMatchObject({ replayed: false, balanceAfterMinor: 100 });
      await expect(api.recordKhataPayment(payment)).resolves.toMatchObject({
        replayed: true,
        receiptReference: first.receiptReference,
        balanceAfterMinor: 100,
      });
      expect(
        await db.pharmacyKhataEvent.count({
          where: { familyAccountId: account.id, kind: 'PAYMENT' },
        })
      ).toBe(1);
      expect(
        await db.pharmacyBookkeepingTransaction.count({
          where: { branchId: home, kind: 'CUSTOMER_RECEIPT' },
        })
      ).toBe(1);
    });
  });
  it('adds stock to one bill line and receives each loyalty and cash tender once', async () => {
    await request(
      staff,
      async (db, api) => {
        const { businessDate } = await openTill(db, api);
        const item = await stock(db);
        const customer = await payer(db);
        const link = {
          ...inputs.linkCustomer,
          patientId: customer.patientId,
          displayName: customer.displayName,
        };
        expect(await api.linkCustomer(link)).toMatchObject({ id: customer.id });
        expect(await api.linkCustomer(link)).toMatchObject({ id: customer.id });
        expect(await db.pharmacyCustomer.count({ where: { patientId: customer.patientId } })).toBe(
          1
        );
        await db.pharmacyLoyaltyPointsEntry.create({
          data: {
            branchId: home,
            customerId: customer.id,
            kind: 'ADJUSTMENT',
            points: 5,
            reason: 'Synthetic starting balance',
            actorId: staff,
            idempotencyKey: randomUUID(),
          },
        });
        const first = await api.addLine(item);
        expect(first).toMatchObject({ replayed: false });
        if (!('line' in first)) throw Error('D27 first sale line missing');
        const moved = await db.pharmacyStockMovement.count({ where: { organizationId: org } });
        await expect(api.addLine(item)).resolves.toMatchObject({
          replayed: true,
          line: { id: first.line.id },
        });
        expect(await db.pharmacySaleLine.count({ where: { saleId } })).toBe(1);
        expect(await db.pharmacyStockMovement.count({ where: { organizationId: org } })).toBe(
          moved
        );
        const points = { ...inputs.redeemPoints, businessDate };
        expect(await api.redeemPoints(points)).toMatchObject({ replayed: false, points: 1 });
        expect(await api.redeemPoints(points)).toMatchObject({ replayed: true, points: 1 });
        expect(
          await db.pharmacyLoyaltyPointsEntry.count({ where: { saleId, kind: 'REDEEM' } })
        ).toBe(1);
        const cash = { ...inputs.tender, businessDate, amountMinor: 300, cashReceivedMinor: 300 };
        expect(await api.tender(cash)).toMatchObject({ replayed: false });
        expect(await api.tender(cash)).toMatchObject({ replayed: true });
        expect(await db.pharmacyTender.count({ where: { saleId } })).toBe(2);
        expect(await db.pharmacySaleEvent.count({ where: { saleId, kind: 'COMPLETED' } })).toBe(1);
      },
      false,
      true
    );
  });

  it.each(['returnLine', 'returnAndRefund', 'returnLines'] as const)(
    '%s returns one unit and refunds its value once on retry',
    async (name) => {
      await request(
        staff,
        async (db, api) => {
          const { businessDate } = await openTill(db, api);
          const item = await stock(db);
          const line = await api.addLine(item);
          if (!('line' in line)) throw Error('D27 sale line missing');
          if (name === 'returnLines') await api.addLine({ ...item, idempotencyKey: randomUUID() });
          const bill = name === 'returnLines' ? 800 : 400;
          await api.tender({
            ...inputs.tender,
            amountMinor: bill,
            cashReceivedMinor: bill,
            businessDate,
          });
          const tender = await db.pharmacyTender.findFirstOrThrow({ where: { saleId } });
          await credential(db);
          // The transaction owns its synthetic credential. Run the real PIN verifier on that connection.
          const auth = vi
            .spyOn(refundApproval, 'authenticateRefundPin')
            .mockImplementation((args) => refundApproval.verifyRefundPin(db, args));
          try {
            const allocation = await db.pharmacySaleLineAllocation.findFirstOrThrow({
              where: { saleLineId: line.line.id },
            });
            const ret = {
              ...inputs.returnLine,
              saleLineId: line.line.id,
              lotId: allocation.inventoryLotId,
            };
            const refund = {
              ...inputs.refundTender,
              idempotencyKey: randomUUID(),
              originalTenderId: tender.id,
              businessDate,
              amountMinor: 100,
            };
            if (name === 'returnLines') {
              const allocations = await db.pharmacySaleLineAllocation.findMany({
                where: { saleLine: { saleId } },
              });
              const group = {
                ...inputs.returnLines,
                lines: allocations.map((a) => ({
                  ...inputs.returnLines.lines[0]!,
                  saleLineId: a.saleLineId,
                  lotId: a.inventoryLotId,
                })),
                refund: {
                  originalTenderId: tender.id,
                  deviceId,
                  businessDate,
                  manualCashFallback: false,
                },
              };
              expect(group.lines).toHaveLength(2);
              const first = await api.returnLines(group);
              expect(first).toHaveProperty('returnId');
              expect(await api.returnLines(group)).toMatchObject({
                returnId: 'returnId' in first ? first.returnId : null,
              });
              expect(await db.pharmacySaleReturn.count({ where: { originalSaleId: saleId } })).toBe(
                1
              );
              expect(
                await db.pharmacyRefund.findMany({
                  where: { saleId },
                  select: { amountMinor: true },
                })
              ).toEqual([{ amountMinor: 200 }]);
              return;
            }
            const go = () =>
              name === 'returnLine'
                ? api.returnLine(ret)
                : api.returnAndRefund({
                    ...ret,
                    refund: { originalTenderId: tender.id, deviceId, businessDate },
                  });
            expect(await go()).toMatchObject({ replayed: false });
            expect(await go()).toMatchObject({ replayed: true });
            if (name === 'returnLine') {
              expect(await api.refundTender(refund)).toMatchObject({ replayed: false });
              expect(await api.refundTender(refund)).toMatchObject({ replayed: true });
            }
            expect(await db.pharmacySaleReturn.count({ where: { originalSaleId: saleId } })).toBe(
              1
            );
            expect(
              await db.pharmacyRefund.findMany({ where: { saleId }, select: { amountMinor: true } })
            ).toEqual([{ amountMinor: 100 }]);
          } finally {
            auth.mockRestore();
          }
        },
        false,
        true
      );
    }
  );

  it('replays a simulated approved card payment within an admitted disposable database', async () => {
    await request(
      owner,
      async (db, api) => {
        const { businessDate } = await openTill(db, api);
        const payment = { ...inputs.sandboxPayment, businessDate };
        if (!paymentSandboxAdmitted()) {
          await expect(api.sandboxPayment(payment)).rejects.toMatchObject({
            code: 'BAD_REQUEST',
            message: 'PAYMENT_SANDBOX_UNAVAILABLE',
          });
          expect(await db.pharmacyTender.count({ where: { saleId } })).toBe(0);
          return;
        }
        await api.addLine(await stock(db));
        const first = await api.sandboxPayment(payment);
        expect(first).toMatchObject({ simulated: true, status: 'APPROVED', replayed: false });
        expect(await api.sandboxPayment(payment)).toMatchObject({
          status: first.status,
          token: first.token,
          history: first.history,
          simulated: true,
          replayed: true,
        });
        expect(
          await db.pharmacyTender.count({ where: { saleId, provider: 'LOCAL_TOKEN_SANDBOX' } })
        ).toBe(1);
      },
      false,
      true
    );
  });

  it('retains one customer, family membership and scanned loyalty card across retries', async () => {
    await request(staff, async (db, api) => {
      const customer = await payer(db);
      const signup = { ...inputs.khataSignup, patientId: customer.patientId };
      const { familyAccountId } = await api.khataSignup(signup);
      expect(await api.khataSignup(signup)).toEqual({
        familyAccountId,
        customerId: customer.id,
        created: false,
      });
      expect(await db.pharmacyFamilyMember.count({ where: { familyAccountId } })).toBe(1);
      const { card, code } = await issueLoyaltyCard(db, scope, { customerId: customer.id });
      const scan = { ...inputs.scanLoyaltyCard, cardToken: code };
      const result = await api.scanLoyaltyCard(scan);
      expect(result).toMatchObject({ id: customer.id });
      expect(
        await db.pharmacyLoyaltyCard.count({ where: { id: card.id, customerId: customer.id } })
      ).toBe(1);
      expect(await api.scanLoyaltyCard(scan)).toEqual(result);
      expect(
        await db.pharmacySale.findUnique({ where: { id: saleId }, select: { customerId: true } })
      ).toEqual({ customerId: customer.id });
    });
  });

  it('holds the bill once and disables a promotion once', async () => {
    await request(staff, async (db, api) => {
      await api.transition(inputs.transition);
      await expect(api.transition(inputs.transition)).rejects.toThrow();
      expect(await db.pharmacySaleEvent.count({ where: { saleId, kind: 'HELD' } })).toBe(1);
      const row = await api.createPromotion(inputs.createPromotion);
      const disable = { ...inputs.disablePromotion, promotionId: row.id };
      await api.disablePromotion(disable);
      const read = () => db.pharmacyPromotion.findUniqueOrThrow({ where: { id: row.id } });
      const disabled = await read();
      expect(disabled.active).toBe(false);
      await outcome(api.disablePromotion(disable));
      expect(await read()).toEqual(disabled);
    });
  });

  it('records one owner setting value for each repeated confirmed save', async () => {
    await request(owner, async (db, api) => {
      await credential(db, owner);
      const sameTransaction = vi
        .spyOn(tenant, 'withTenantDb')
        .mockImplementation(async (id, work) => {
          expect(id).toBe(org);
          return work(db);
        });
      try {
        expect(await api.discountMaximum({ branchId: home })).toMatchObject({ canChange: true });
        for (const name of ['saveDiscountMaximum', 'saveBillDiscountSetting'] as const) {
          const result = await call(api, name, home);
          expect(await call(api, name, home)).toEqual(result);
        }
        expect(
          await db.organization.findUnique({
            where: { id: org },
            select: { pharmacyMaxDiscountBps: true, pharmacyBillDiscountEnabled: true },
          })
        ).toEqual({ pharmacyMaxDiscountBps: 1, pharmacyBillDiscountEnabled: true });
      } finally {
        sameTransaction.mockRestore();
      }
    });
  });

  it('opens and closes each shift once, then closes and reopens the day once', async () => {
    await request(
      staff,
      async (db, api) => {
        await db.pharmacyBranch.update({ where: { id: home }, data: { cashShiftsEnabled: true } });
        const { drawer, businessDate } = await openTill(db, api);
        const original = await db.pharmacyCashShift.findFirstOrThrow({
          where: { drawerSessionId: drawer.id },
        });
        const close = { ...inputs.closeShift, shiftId: original.id, countedCashMinor: 100 };
        const first = await api.closeShift(close);
        expect(first).toMatchObject({ countedMinor: 100 });
        expect(await api.closeShift(close)).toEqual(first);
        expect(
          await db.auditLog.count({
            where: { targetId: original.id, action: 'pharmacy.cashShift.close' },
          })
        ).toBe(1);
        const open = { ...inputs.openShift, drawerSessionId: drawer.id, openingFloatMinor: 100 };
        const next = await api.openShift(open);
        expect(next.replayed).toBe(false);
        expect(await api.openShift(open)).toMatchObject({
          replayed: true,
          shift: { id: next.shift.id },
        });
        expect(await db.pharmacyCashShift.count({ where: { drawerSessionId: drawer.id } })).toBe(2);
        await api.closeShift({ ...close, shiftId: next.shift.id });
        const preview = await api.closePreview({ branchId: home, businessDate });
        const day = {
          ...inputs.closeDay,
          businessDate,
          sourceHash: preview.totals.sourceHash,
          counts: [{ drawerSessionId: drawer.id, countedCashMinor: 100 }],
        };
        const closed = await api.closeDay(day);
        expect(await api.closeDay(day)).toEqual(closed);
        expect(await db.pharmacyDailyClose.count({ where: { branchId: home, businessDate } })).toBe(
          1
        );
        await credential(db);
        const sameTransaction = vi
          .spyOn(tenant, 'withTenantDb')
          .mockImplementation(async (id, work) => {
            expect(id).toBe(org);
            return work(db);
          });
        try {
          const reopen = { ...inputs.reopenDay, businessDate, closeId: closed.id };
          const reopened = await api.reopenDay(reopen);
          expect(await api.reopenDay(reopen)).toEqual(reopened);
          expect(await db.pharmacyDayReopen.count({ where: { closeId: closed.id } })).toBe(1);
        } finally {
          sameTransaction.mockRestore();
        }
      },
      false,
      true
    ); // a branch that cannot sell cannot open a drawer, so it is licensed
  });

  it('discards one tender key after authenticating its independent manager', async () => {
    await request(
      staff,
      async (db, api) => {
        const profile = await credential(db, owner);
        const { businessDate } = await openTill(db, api);
        const discard = {
          ...inputs.discardTenderAttempt,
          attempt: { ...inputs.tender, businessDate },
          approval: { ...inputs.discardTenderAttempt.approval, staffProfileId: profile.id },
        };
        const sameTransaction = vi
          .spyOn(tenant, 'withTenantDb')
          .mockImplementation(async (id, work) => {
            expect(id).toBe(org);
            return work(db);
          });
        try {
          expect(await api.discardTenderAttempt(discard)).toEqual({ status: 'DISCARDED' });
          expect(await api.discardTenderAttempt(discard)).toEqual({ status: 'DISCARDED' });
          expect(
            await db.pharmacyMoneyIdempotencyKey.count({
              where: { key: discard.attempt.idempotencyKey, deviceId },
            })
          ).toBe(1);
          expect(await db.pharmacyTender.count({ where: { saleId } })).toBe(0);
        } finally {
          sameTransaction.mockRestore();
        }
      },
      false,
      true
    ); // a branch that cannot sell cannot open a drawer, so it is licensed
  });

  it('claims one receipt message and one hosted link across a repeated till request', async () => {
    await request(
      staff,
      async (db, api) => {
        const customer = await payer(db);
        await db.pharmacyCustomer.update({
          where: { id: customer.id },
          data: { whatsappOptIn: true },
        });
        await db.pharmacyPatient.update({
          where: { id: customer.patientId },
          data: { phone: '+12025550100' },
        });
        await api.linkCustomer({ ...inputs.linkCustomer, patientId: customer.patientId });
        const { businessDate } = await openTill(db, api);
        await api.addLine(await stock(db));
        await api.tender({
          ...inputs.tender,
          businessDate,
          amountMinor: 400,
          cashReceivedMinor: 400,
        });
        const config = readWhatsAppConfig({
          PHARMACY_WHATSAPP_ORGANIZATION_ID: org,
          PHARMACY_WHATSAPP_PHONE_NUMBER_ID: 'd27-fake',
          PHARMACY_WHATSAPP_TEMPLATE_RECEIPT_LINK: 'd27_receipt',
        });
        const provider = new MockWhatsAppProvider(config);
        const defer = vi.fn();
        const send = messages.sendWhatsAppReceiptLink;
        vi.stubEnv('PLATFORM_BASE_DOMAIN', 'example.invalid');
        const local = vi
          .spyOn(messages, 'sendWhatsAppReceiptLink')
          .mockImplementation((input) => send({ ...input, config, provider, defer }));
        try {
          expect(await api.counterReceiptWhatsApp(inputs.counterReceiptWhatsApp)).toMatchObject({
            outcome: 'QUEUED',
          });
          expect(await api.counterReceiptWhatsApp(inputs.counterReceiptWhatsApp)).toMatchObject({
            outcome: 'DUPLICATE',
          });
          expect(await db.pharmacyHostedReceipt.count({ where: { saleId } })).toBe(1);
          expect(
            await db.pharmacyMessageLog.count({
              where: { kind: 'RECEIPT_LINK', customerId: customer.id },
            })
          ).toBe(1);
          expect(defer).toHaveBeenCalledTimes(1);
          expect(provider.calls).toHaveLength(0);
        } finally {
          local.mockRestore();
          vi.unstubAllEnvs();
        }
      },
      false,
      true
    );
  });

  it('uses one day-close row for a repeated daily close', async () => {
    await request(staff, async (db, api) => {
      const businessDate = await currentPharmacyBusinessDate(db, scope);
      const input = { branchId: home, businessDate };
      await api.dailyClose(input);
      const first = await db.pharmacyDailyClose.findFirstOrThrow({ where: input });
      expect(await outcome(api.dailyClose(input))).toMatchObject({ code: 'BAD_REQUEST' });
      expect(await db.pharmacyDailyClose.findMany({ where: input })).toEqual([first]);
    });
  });
});
