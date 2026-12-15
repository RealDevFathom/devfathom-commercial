import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  readKhataReminderSettings,
  saveKhataReminderSettings,
} from './khata-reminder-branch-settings';
import type { KhataReminderSettings } from './khata-reminder-settings';

const scope = { organizationId: 'business-a', branchId: 'branch-a', actorId: 'synthetic-admin' };
const activeBranch = { organizationId: 'business-a', id: 'branch-a', active: true };
const settings = { enabled: true, cadenceDays: 7, minBalanceMinor: 10_001 };
const findFirst = vi.fn();
const updateMany = vi.fn();
const db = { pharmacyBranch: { findFirst, updateMany } } as unknown as ScopedDb;

beforeEach(() => {
  findFirst.mockReset();
  updateMany.mockReset();
});

describe('readKhataReminderSettings', () => {
  it('reads the active branch in the selected business and projects all settings without rounding', async () => {
    findFirst.mockResolvedValue({
      khataReminderEnabled: false,
      khataReminderCadenceDays: 1,
      khataReminderMinBalanceMinor: 101,
      khataReminderRevision: 0,
    });
    await expect(readKhataReminderSettings(db, scope)).resolves.toStrictEqual({
      settings: { enabled: false, cadenceDays: 1, minBalanceMinor: 101 },
      revision: 0,
    });
    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: activeBranch,
      select: {
        khataReminderEnabled: true,
        khataReminderCadenceDays: true,
        khataReminderMinBalanceMinor: true,
        khataReminderRevision: true,
      },
    });
  });

  it('returns NOT_FOUND when no active branch matches the scope', async () => {
    findFirst.mockResolvedValue(null);
    await expect(readKhataReminderSettings(db, scope)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('saveKhataReminderSettings', () => {
  it.each([
    { enabled: false, cadenceDays: 1, minBalanceMinor: 100 },
    { enabled: true, cadenceDays: 30, minBalanceMinor: 100_000_000 },
    settings,
  ])('writes exactly the validated values with one revision bump (%j)', async (newSettings) => {
    updateMany.mockResolvedValue({ count: 1 });
    await expect(
      saveKhataReminderSettings(db, scope, { revision: 0, settings: newSettings })
    ).resolves.toStrictEqual({
      settings: newSettings,
      revision: 1,
    });
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { ...activeBranch, khataReminderRevision: 0 },
      data: {
        khataReminderEnabled: newSettings.enabled,
        khataReminderCadenceDays: newSettings.cadenceDays,
        khataReminderMinBalanceMinor: newSettings.minBalanceMinor,
        khataReminderRevision: { increment: 1 },
      },
    });
  });

  it.each([
    ['enabled', { ...settings, enabled: '' }, 'invalid_type'],
    ['enabled', { enabled: undefined, cadenceDays: 7, minBalanceMinor: 100 }, 'invalid_type'],
    ['cadenceDays', { ...settings, cadenceDays: -1 }, 'too_small'],
    ['cadenceDays', { ...settings, cadenceDays: 0 }, 'too_small'],
    ['cadenceDays', { ...settings, cadenceDays: 31 }, 'too_big'],
    ['cadenceDays', { ...settings, cadenceDays: 1.5 }, 'invalid_type'],
    ['cadenceDays', { ...settings, cadenceDays: '7' }, 'invalid_type'],
    ['minBalanceMinor', { ...settings, minBalanceMinor: -1 }, 'too_small'],
    ['minBalanceMinor', { ...settings, minBalanceMinor: 0 }, 'too_small'],
    ['minBalanceMinor', { ...settings, minBalanceMinor: 99 }, 'too_small'],
    ['minBalanceMinor', { ...settings, minBalanceMinor: 100_000_001 }, 'too_big'],
    ['minBalanceMinor', { ...settings, minBalanceMinor: 100.5 }, 'invalid_type'],
    ['minBalanceMinor', { ...settings, minBalanceMinor: '' }, 'invalid_type'],
  ])('rejects invalid %s in %j before any write', async (field, invalidSettings, issueCode) => {
    await expect(
      saveKhataReminderSettings(db, scope, {
        revision: 0,
        settings: invalidSettings as unknown as KhataReminderSettings,
      })
    ).rejects.toMatchObject({
      issues: [expect.objectContaining({ path: [field], code: issueCode })],
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('rejects unknown settings fields before any write', async () => {
    const extra = { ...settings, branchId: 'branch-b' };
    await expect(
      saveKhataReminderSettings(db, scope, { revision: 0, settings: extra })
    ).rejects.toMatchObject({
      issues: [expect.objectContaining({ code: 'unrecognized_keys', keys: ['branchId'] })],
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([0, 2])(
    'returns the same conflict unless exactly one matching row was updated (%i rows)',
    async (count) => {
      updateMany.mockResolvedValue({ count });
      await expect(
        saveKhataReminderSettings(db, scope, { revision: 3, settings })
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'The reminder schedule changed. Reload before saving.',
      });
      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ...activeBranch, khataReminderRevision: 3 },
        })
      );
    }
  );
});
