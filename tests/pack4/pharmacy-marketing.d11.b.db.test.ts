// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  caller,
  cases,
  cutoff,
  draft,
  template,
  fixtures,
  from,
  grantAllBranches,
  future,
  replayDb,
  scope,
  settings,
  setupDatabase,
  snapshot,
  suite,
} from './pharmacy-marketing.d11.fixtures';

suite('D11 pharmacy marketing replay through the restricted runtime caller', () => {
  setupDatabase();
  it('approve applies its state transition once', async () => {
    await fixtures(async (db, home, outsider) => {
      const request = await caller(db, home);
      const { branchId, campaignId } = home.assigned;
      const input = { branchId, campaignId };
      expect(await request.approve(input)).toEqual({ status: 'APPROVED' });
      const once = await snapshot(db, home, outsider);
      await scope(db, home, 'admin');
      await expect(request.approve(input)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Only a draft can be approved.',
      });
      expect(await snapshot(db, home, outsider)).toEqual(once);
    });
  });

  it('resumeSending clears a pause once', async () => {
    await fixtures(async (db, home, outsider) => {
      await grantAllBranches(db, home);
      const request = await caller(db, home);
      await db.pharmacyMarketingSendPolicy.create({
        data: { organizationId: home.org, pausedAt: cutoff, pauseReason: 'Synthetic pause' },
      });
      const { branchId } = home.assigned;
      expect(await request.resumeSending({ branchId })).toEqual({ resumed: true });
      const once = await snapshot(db, home, outsider);
      await scope(db, home, 'admin');
      expect(await request.resumeSending({ branchId })).toEqual({ resumed: false });
      expect(await snapshot(db, home, outsider)).toEqual(once);
    });
  });

  for (const name of ['sandbox', 'sandboxDue'] as const) {
    it(`${name} reserves one attempt for an identical request key`, async () => {
      await fixtures(async (db, home, outsider) => {
        const request = await caller(db, home);
        const { branchId, campaignId } = home.assigned;
        await db.pharmacyCampaign.update({
          where: { id: campaignId },
          data: {
            status: 'CAPTURED',
            ownerApprovedByUserId: home.users.admin,
            ownerApprovedAt: cutoff,
          },
        });
        // No customer details or provider. An ineligible synthetic capture reserves a
        // suppressed sandbox attempt, which still exercises the database request key.
        const patient = await db.pharmacyPatient.create({
          data: { organizationId: home.org, displayName: 'Synthetic participant' },
        });
        const customer = await db.pharmacyCustomer.create({
          data: {
            organizationId: home.org,
            patientId: patient.id,
            displayName: 'Synthetic participant',
            whatsappOptIn: false,
          },
        });
        const capture = await db.pharmacyCampaignCapture.create({
          data: {
            organizationId: home.org,
            branchId,
            campaignId,
            customerId: customer.id,
            channel: 'WHATSAPP',
            idempotencyKey: randomUUID(),
          },
        });
        const dispatch = () =>
          replayDb.run({ db, tenant: home }, () => cases[name](request, home.assigned));
        expect(await dispatch()).toMatchObject(
          name === 'sandbox' ? { mode: 'SANDBOX', suppressed: 1 } : { simulated: true }
        );
        const attempts = await db.pharmacyCampaignDispatchAttempt.findMany({
          where: { organizationId: home.org, captureId: capture.id },
          include: { events: true },
        });
        expect(attempts).toHaveLength(1);
        expect(attempts[0]?.events).toEqual([expect.objectContaining({ state: 'SUPPRESSED' })]);
        const once = await snapshot(db, home, outsider);
        await scope(db, home, 'admin');
        expect(await dispatch()).toMatchObject(
          name === 'sandbox' ? { mode: 'SANDBOX', suppressed: 1 } : { simulated: true }
        );
        expect(await snapshot(db, home, outsider)).toEqual(once);
      });
    });
  }

  it('capture transitions the authorized campaign once and reports replay', async () => {
    await fixtures(async (db, home, outsider) => {
      await grantAllBranches(db, home);
      const request = await caller(db, home);
      const { branchId, campaignId } = home.assigned;
      const organization = await db.organization.findUniqueOrThrow({ where: { id: home.org } });
      const hour = Number(
        new Intl.DateTimeFormat('en-GB', {
          timeZone: organization.timezone ?? 'UTC',
          hour: '2-digit',
          hourCycle: 'h23',
        }).format(new Date())
      );
      const quiet = { startHour: (hour + 12) % 24, endHour: (hour + 13) % 24 };
      await db.pharmacyCampaign.update({
        where: { id: campaignId },
        data: {
          quietHours: quiet,
          status: 'APPROVED',
          ownerApprovedByUserId: home.users.admin,
          ownerApprovedAt: cutoff,
        },
      });
      await request.updateSendPolicy({
        branchId,
        ...settings,
        quietStartHour: quiet.startHour,
        quietEndHour: quiet.endHour,
      });
      expect(await request.capture({ branchId, campaignId })).toMatchObject({ replay: false });
      expect(await db.pharmacyCampaign.findUnique({ where: { id: campaignId } })).toMatchObject({
        status: 'CAPTURED',
      });
      const once = await snapshot(db, home, outsider);
      await scope(db, home, 'admin');
      expect(await request.capture({ branchId, campaignId })).toMatchObject({ replay: true });
      expect(await snapshot(db, home, outsider)).toEqual(once);
    });
  });

  it('issueVoucher inserts once for the same voucher code', async () => {
    await fixtures(async (db, home, outsider) => {
      const request = await caller(db, home);
      const input = {
        branchId: home.assigned.branchId,
        code: 'D11-VOUCHER',
        name: 'Synthetic voucher',
        body: 'Synthetic retail offer. Reply STOP to opt out.',
        discountMinor: 100,
        maxUses: 2,
        validUntil: future(),
        reviewed: true as const,
      };
      await request.issueVoucher(input);
      expect(
        await db.pharmacyVoucher.count({ where: { organizationId: home.org, code: input.code } })
      ).toBe(1);
      const once = await snapshot(db, home, outsider);
      await scope(db, home, 'admin');
      // A duplicate-key error aborts the statement's transaction; isolate it so the snapshot can run.
      await db.$executeRawUnsafe('SAVEPOINT d11_voucher_replay');
      try {
        await expect(request.issueVoucher(input)).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'A voucher with this code already exists in this branch.',
        });
      } finally {
        await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT d11_voucher_replay');
      }
      expect(await snapshot(db, home, outsider)).toEqual(once);
    });
  });

  it('revokeVoucher revokes once without rewriting the reason or timestamp', async () => {
    await fixtures(async (db, home, outsider) => {
      const request = await caller(db, home);
      const { branchId } = home.assigned;
      await cases.issueVoucher(request, home.assigned);
      const voucher = await db.pharmacyVoucher.findFirstOrThrow({
        where: { organizationId: home.org, branchId },
      });
      const input = { branchId, voucherId: voucher.id, reason: 'Synthetic revocation' };
      expect(await request.revokeVoucher(input)).toEqual({
        voucherId: voucher.id,
        revoked: true,
      });
      const once = await snapshot(db, home, outsider);
      await scope(db, home, 'admin');
      await expect(request.revokeVoucher(input)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'This voucher was not found or is already revoked.',
      });
      expect(await snapshot(db, home, outsider)).toEqual(once);
    });
  });

  for (const name of ['reviewBasket', 'reviewGrowth'] as const) {
    it(`${name} records one terminal review for the same decision`, async () => {
      await fixtures(async (db, home, outsider) => {
        const request = await caller(db, home);
        const { branchId, insightId } = home.assigned;
        const growth = name === 'reviewGrowth';
        await db.growthInsight.create({
          data: {
            id: insightId,
            organizationId: home.org,
            branchId,
            actorId: home.users.admin,
            vertical: 'PHARMACY',
            schemaVersion: 1,
            status: 'READY',
            inputHash: 'a'.repeat(64),
            provider: growth ? 'synthetic' : 'DETERMINISTIC_BASKET',
            model: 'v1',
            snapshot: growth
              ? {
                  vertical: 'PHARMACY',
                  currency: 'PKR',
                  current: { from: from.toISOString(), cutoff: cutoff.toISOString() },
                  comparison: { from: '2024-12-31T00:00:00.000Z', cutoff: from.toISOString() },
                  facts: [
                    {
                      ref: 'e1',
                      metric: 'loyalty_eligible_count',
                      value: '10',
                      period: 'CURRENT',
                      cohortSize: 10,
                      coverage: 'COMPLETE',
                      freshAt: cutoff.toISOString(),
                    },
                  ],
                  actions: [{ ref: 'a1', kind: 'LOYALTY_REVIEW' }],
                }
              : {},
            output: {
              recommendations: [
                growth
                  ? {
                      actionRef: 'a1',
                      evidenceRefs: ['e1'],
                      hypothesis: 'REVIEW_RETENTION',
                      limitations: ['OBSERVATIONAL'],
                    }
                  : { productIds: [randomUUID(), randomUUID()] },
              ],
            },
          },
        });
        expect(await cases[name](request, home.assigned)).toMatchObject({ replay: false });
        expect(
          await db.pharmacyGrowthReview.count({ where: { organizationId: home.org, insightId } })
        ).toBe(1);
        const once = await snapshot(db, home, outsider);
        await scope(db, home, 'admin');
        expect(await cases[name](request, home.assigned)).toMatchObject({ replay: true });
        expect(await snapshot(db, home, outsider)).toEqual(once);
      });
    });
  }

  for (const name of ['assist', 'profileHealth', 'reviewReply'] as const) {
    it(`${name} makes no business writes on either call with AI disabled`, async () => {
      await fixtures(async (db, home, outsider) => {
        const before = await snapshot(db, home, outsider);
        const request = await caller(db, home);
        const first = await cases[name](request, home.assigned);
        expect(first).toBeDefined();
        expect(await cases[name](request, home.assigned)).toEqual(first);
        expect(await snapshot(db, home, outsider)).toEqual(before);
      });
    });
  }

  it('attributeReceipts persists one attribution for a qualifying synthetic receipt', async () => {
    await fixtures(async (db, home, outsider) => {
      const request = await caller(db, home);
      const organizationId = home.org;
      const { branchId, campaignId } = home.assigned;
      const at = (hour: number) => new Date(from.getTime() + hour * 3_600_000);
      const patient = await db.pharmacyPatient.create({
        data: { organizationId, displayName: 'Synthetic participant' },
      });
      const customer = await db.pharmacyCustomer.create({
        data: {
          organizationId,
          patientId: patient.id,
          displayName: 'Synthetic participant',
        },
      });
      const capture = await db.pharmacyCampaignCapture.create({
        data: {
          organizationId,
          branchId,
          campaignId,
          customerId: customer.id,
          channel: 'WHATSAPP',
          capturedAt: at(1),
          idempotencyKey: randomUUID(),
        },
      });
      // Record made-up delivery evidence directly. No provider, phone number or message is used.
      const attempt = await db.pharmacyCampaignDispatchAttempt.create({
        data: {
          organizationId,
          captureId: capture.id,
          requestKey: randomUUID(),
          attemptNumber: 1,
          provider: 'meta',
          senderId: randomUUID(),
          reservedAt: at(2),
        },
      });
      const identity = {
        organizationId,
        attemptId: attempt.id,
        provider: attempt.provider,
        senderId: attempt.senderId,
        providerMessageId: randomUUID(),
      };
      const acceptance = await db.pharmacyCampaignDeliveryEvent.create({
        data: {
          id: randomUUID(),
          ...identity,
          eventKey: randomUUID(),
          state: 'PROVIDER_ACCEPTED',
          occurredAt: at(3),
          recordedAt: at(3),
        },
      });
      await db.pharmacyCampaignDeliveryEvent.create({
        data: {
          id: randomUUID(),
          ...identity,
          eventKey: randomUUID(),
          state: 'DELIVERED',
          acceptanceId: acceptance.id,
          occurredAt: at(4),
          recordedAt: at(4),
        },
      });
      const medicine = await db.medicine.create({
        data: {
          organizationId,
          productName: 'Synthetic retail item',
          productFamily: 'FRONT_SHOP',
        },
      });
      const presentation = await db.presentation.create({
        data: {
          organizationId,
          medicineId: medicine.id,
          presentation: 'Synthetic single unit',
        },
      });
      const pack = await db.packLevel.create({
        data: {
          organizationId,
          presentationId: presentation.id,
          versionGroupId: randomUUID(),
          version: 1,
          level: 'UNIT',
          unitsPerParent: 1,
          effectiveFrom: from,
        },
      });
      const sale = await db.pharmacySale.create({
        data: {
          organizationId,
          branchId,
          customerId: customer.id,
          createdByUserId: home.users.admin,
          status: 'COMPLETED',
          receiptNumber: 1,
          completedAt: at(5),
          businessDate: from,
        },
      });
      const line = await db.pharmacySaleLine.create({
        data: {
          organizationId,
          branchId,
          saleId: sale.id,
          medicineId: medicine.id,
          presentationId: presentation.id,
          packLevelId: pack.id,
          saleUnit: 'UNIT',
          quantity: 1,
          canonicalUnitsPerSaleUnit: 1,
          canonicalUnits: 1,
          unitPriceMinor: 100,
          grossMinor: 100,
          proRataCeilingMinor: 100,
          unitCostMinor: 0,
          idempotencyKey: randomUUID(),
        },
      });
      await db.financeJournalEntry.create({
        data: {
          organizationId,
          branchId,
          sourceKind: 'PHARMACY_SALE_LINE',
          sourceId: line.id,
          description: 'Synthetic retail receipt',
          actorId: home.users.admin,
          occurredAt: at(5),
          idempotencyKey: randomUUID(),
          lines: {
            create: [
              {
                branchId,
                sourceLineId: line.id,
                accountCode: 'SALES_REVENUE',
                side: 'CREDIT',
                amountMinor: 100,
              },
              {
                branchId,
                sourceLineId: line.id,
                accountCode: 'SALES_CLEARING',
                side: 'DEBIT',
                amountMinor: 100,
              },
            ],
          },
        },
      });
      expect(await cases.attributeReceipts(request, home.assigned)).toMatchObject({ created: 1 });
      expect(
        await db.pharmacyCampaignAttribution.findMany({ where: { organizationId, campaignId } })
      ).toEqual([expect.objectContaining({ receiptId: sale.id, recoveredSalesMinor: 100 })]);
      const once = await snapshot(db, home, outsider);
      await scope(db, home, 'admin');
      expect(await cases.attributeReceipts(request, home.assigned)).toMatchObject({ created: 0 });
      expect(await snapshot(db, home, outsider)).toEqual(once);
    });
  });

  for (const name of [
    'approveTemplate',
    'createDraft',
    'generateBaskets',
    'generateGrowth',
    'updateSendPolicy',
  ] as const) {
    describe(name, () => {
      let before: Awaited<ReturnType<typeof snapshot>>;
      let once: typeof before;
      let replay: typeof before;
      beforeAll(async () => {
        await fixtures(async (db, home, outsider) => {
          const request = await caller(db, home);
          if (name === 'updateSendPolicy') await grantAllBranches(db, home);
          if (name === 'generateGrowth')
            await db.organization.update({
              where: { id: home.org },
              data: { askFathomEnabled: true },
            });
          before = await snapshot(db, home, outsider);
          await scope(db, home, 'admin');
          const provider =
            name === 'generateGrowth'
              ? vi
                  .mocked(
                    (await import('@/lib/ai/growth-recommendations')).generateGrowthRecommendations
                  )
                  .mockClear()
              : null;
          const first = await cases[name](request, home.assigned);
          expect(first).toBeDefined();
          once = await snapshot(db, home, outsider);
          await scope(db, home, 'admin');
          expect(await cases[name](request, home.assigned)).toEqual(first);
          replay = await snapshot(db, home, outsider);
          expect(replay[1]).toEqual(before[1]);
          if (name !== 'updateSendPolicy') {
            const { branchId, requestId, templateId } = home.assigned;
            await scope(db, home, 'admin');
            const conflict = {
              approveTemplate: () =>
                request.approveTemplate({ branchId, requestId, ...template, name: 'Changed' }),
              createDraft: () =>
                request.createDraft({ branchId, requestId, ...draft(templateId), name: 'Changed' }),
              generateGrowth: () =>
                request.generateGrowth({
                  branchId,
                  requestId,
                  from: new Date('2024-12-31'),
                  cutoff,
                }),
              generateBaskets: () =>
                request.generateBaskets({
                  branchId,
                  requestId,
                  from,
                  cutoff,
                  config: {
                    minimumPairCount: 3,
                    minimumSupport: 0.1,
                    minimumConfidence: 0.5,
                    minimumLift: 1,
                    maximumProposals: 2,
                  },
                }),
            };
            await expect(conflict[name]()).rejects.toMatchObject({ code: 'CONFLICT' });
            expect(await snapshot(db, home, outsider)).toEqual(once);
            await scope(db, home, 'admin');
            if (provider) expect(provider).toHaveBeenCalledTimes(1);
            const next = await cases[name](request, { ...home.assigned, requestId: randomUUID() });
            if (provider) expect(provider).toHaveBeenCalledTimes(2);
            expect(first).toMatchObject({ id: expect.any(String) });
            expect(next).toMatchObject({ id: expect.any(String) });
            if ('id' in first) expect(next.id).not.toBe(first.id);
            const after = await snapshot(db, home, outsider);
            expect(after[0]).not.toEqual(once[0]);
            expect(after[1]).toEqual(before[1]);
          }
        });
      });
      it('persists the first authorized call', () => {
        expect(once[0]).not.toEqual(before[0]);
        expect(once[1]).toEqual(before[1]);
      });
      it('changes business state only on the first identical call', () => {
        expect(replay[0]).toEqual(once[0]);
      });
    });
  }
});
