'use server';

import { revalidatePath } from 'next/cache';
import { TRPCError } from '@trpc/server';
import { recordAudit, recordRefusedAudit } from '@/server/audit';
import {
  bindOfficeScope,
  canPerformOfficeAction,
  UniversityAccessError,
  withUniversityStaff,
} from '@/lib/university/access';

import { previewProgramWithdrawal } from '@/lib/university/academics';
import { parsePkr } from '@/lib/university/finance';
import { AllocationConflict } from '@/lib/university/services';
import { findRecordOptions } from '@/lib/university/record-options';
import { recordSource } from '@/lib/university/record-fields';
import { columnLabel, fieldLabel, fieldValue, visibleColumn } from '@/lib/university/presentation';
import { sheetAction } from '@/lib/university/teaching';
import { universityOffices } from '@/lib/university/offices';

export async function searchOfficeRecords(
  officeKey: string,
  actionKey: string,
  fieldName: string,
  query: string,
  scope?: string
) {
  const office = universityOffices.get(officeKey);
  const action = office?.actions.find((item) => item.key === actionKey);
  if (!office || !action || !action.fields.some((field) => field.name === fieldName))
    throw new UniversityAccessError();
  const source = recordSource(officeKey, actionKey, fieldName, scope);
  if (!source || typeof query !== 'string') return [];
  return withUniversityStaff(async (ctx) => {
    if (!canPerformOfficeAction(ctx, office, action)) throw new UniversityAccessError();
    await bindOfficeScope(ctx, office);
    return findRecordOptions(ctx, source, query);
  });
}
export async function reviewWithdrawal(studentProgramId: string) {
  const office = universityOffices.get('academics')!;
  const action = office.actions.find((a) => a.key === 'withdraw-program')!;
  if (typeof studentProgramId !== 'string' || !studentProgramId || studentProgramId.length > 2000)
    throw new UniversityAccessError();
  return withUniversityStaff(async (ctx) => {
    if (!canPerformOfficeAction(ctx, office, action)) throw new UniversityAccessError();
    await bindOfficeScope(ctx, office);
    return previewProgramWithdrawal(ctx, studentProgramId);
  });
}

export type OfficeResult = {
  field?: string;
  previewToken?: string;
  table?: { caption: string; columns: string[]; numeric: boolean[]; rows: string[][] };
  ok: boolean;
  message: string;
  result?: { label: string; value: string }[];
  download?: { name: string; content: string; mimeType: string };
};

function resultTable(caption: string, rows: Record<string, unknown>[]) {
  const keys = Array.from(new Set(rows.flatMap(Object.keys))).filter(visibleColumn);
  return {
    caption,
    columns: keys.map(columnLabel),
    numeric: keys.map((key) => /paisa$/i.test(key) || key === 'credits' || key === 'installment'),
    rows: rows.map((row) => keys.map((key) => fieldValue(key, row[key]))),
  };
}

export async function performOfficeAction(
  officeKey: string,
  actionKey: string,
  _previous: OfficeResult,
  form: FormData
): Promise<OfficeResult> {
  const office = universityOffices.get(officeKey);
  const action =
    officeKey === 'academics' && actionKey === sheetAction.key
      ? sheetAction
      : office?.actions.find((item) => item.key === actionKey);
  if (!office || !action) return { ok: false, message: 'Unknown university operation.' };
  let invalidField: string | undefined;
  const attempt: { actor?: { organizationId: string; actorId: string } } = {};
  const audit = {
    actorType: 'USER',
    source: 'SYSTEM',
    category: 'university',
    operation: 'EXECUTE',
    action: `university.${officeKey}.${actionKey}`,
    path: `/university/${officeKey}`,
  } as const;
  try {
    const result = await withUniversityStaff(async (ctx) => {
      attempt.actor = { organizationId: ctx.organizationId, actorId: ctx.userId };
      if (!canPerformOfficeAction(ctx, office, action)) throw new UniversityAccessError();
      await bindOfficeScope(ctx, office);
      if (action.confirmation && form.get('confirmed') !== 'yes')
        throw new Error('Confirm this operation before continuing.');
      if (action.unavailableReason) throw new Error(action.unavailableReason);
      const input: Record<string, string> = {};
      for (const field of action.fields) {
        invalidField = field.name;
        const value = form.get(field.name);
        if (value !== null && typeof value !== 'string') throw new Error('Invalid field value.');
        const text =
          officeKey === 'imports' && field.name === 'manifest'
            ? (value ?? '')
            : (value ?? '').trim();
        if (field.required && !text)
          throw new Error(`Enter ${fieldLabel(field.label).toLowerCase()}.`);
        if (text && field.options && !field.options.includes(text))
          throw new Error(`Choose a valid ${fieldLabel(field.label).toLowerCase()}.`);
        if (text.length > (field.type === 'textarea' ? 250_000 : 2_000))
          throw new Error(`${field.label} exceeds its size limit.`);
        if (officeKey === 'finance' && field.name === 'amount' && text) parsePkr(text);
        input[field.name] = text;
        invalidField = undefined;
      }
      if (officeKey === 'academics' && actionKey === 'withdraw-program') {
        input.confirmed = form.get('confirmed') === 'yes' ? 'yes' : '';
        input.withdrawalToken = String(form.get('withdrawalToken') ?? '');
      }
      if (officeKey === 'finance' && actionKey === 'statement') {
        const token = form.get('previewToken');
        if (typeof token !== 'string' || !token)
          throw new Error('Preview this statement before importing it.');
        input.previewToken = token;
      }
      const value = await action.run(ctx, input);
      await recordAudit(
        {
          ...audit,
          ...attempt.actor,
          outcome: 'SUCCESS',
        },
        ctx.db
      );
      if (value && typeof value === 'object') {
        const exportFile = value as Record<string, unknown>;
        const name = exportFile.fileName ?? exportFile.filename;
        const content = exportFile.content ?? exportFile.csv;
        if (typeof name === 'string' && typeof content === 'string' && name.endsWith('.csv')) {
          return { download: { name, content, mimeType: 'text/csv;charset=utf-8' } };
        }
      }
      if (officeKey === 'imports' && actionKey === 'specimen')
        return {
          download: {
            name: 'source-manifest-example.json',
            content: JSON.stringify(value, null, 2),
            mimeType: 'application/json',
          },
        };
      if (officeKey === 'finance' && actionKey === 'preview-statement' && Array.isArray(value)) {
        return {
          previewToken: value[0]?.previewToken,
          table: resultTable('Bank statement preview', value),
        };
      }
      let table: OfficeResult['table'];
      let summary = value;
      if (
        officeKey === 'finance' &&
        actionKey === 'preview-assessment' &&
        value &&
        typeof value === 'object' &&
        'changes' in value &&
        Array.isArray(value.changes)
      ) {
        const { changes, ...totals } = value;
        summary = totals;
        if (changes.length) table = resultTable('Tuition changes in this batch', changes);
      }
      const rows = Array.isArray(summary) ? summary : [summary];
      const result = rows.flatMap((row) =>
        row && typeof row === 'object'
          ? Object.entries(row)
              .filter(([key]) => visibleColumn(key))
              .map(([key, entry]) => ({ label: columnLabel(key), value: fieldValue(key, entry) }))
              .filter((entry) => entry.value !== '—')
          : []
      );
      return { result, table };
    });
    // A failed refresh cannot roll back an operation that already committed.
    try {
      revalidatePath(`/university/${officeKey}`);
      if (officeKey === 'academics') revalidatePath('/university/academics/sections');
    } catch {
      console.error('University office refresh failed after a completed operation.');
    }
    return { ok: true, message: 'Completed.', ...result };
  } catch (error) {
    const message =
      error instanceof Error &&
      (error.constructor === Error ||
        error instanceof UniversityAccessError ||
        error instanceof AllocationConflict ||
        (error instanceof TRPCError &&
          ['BAD_REQUEST', 'CONFLICT', 'FORBIDDEN', 'NOT_FOUND'].includes(error.code))) &&
      error.message.length <= 240
        ? error.message
        : 'The operation could not be completed. Check the references and try again.';
    const actor = attempt.actor;
    if (actor) {
      try {
        // The failed operation rolled back. Recheck access for the independent
        // audit transaction and bind it to the original tenant and member.
        await withUniversityStaff(async (ctx) => {
          if (ctx.organizationId !== actor.organizationId || ctx.userId !== actor.actorId)
            throw new UniversityAccessError();
          await recordRefusedAudit(
            {
              ...audit,
              ...actor,
              errorCode: error instanceof UniversityAccessError ? 'FORBIDDEN' : 'OPERATION_REFUSED',
            },
            ctx.db
          );
        });
      } catch {
        console.error('University operation refusal could not be audited.');
        return {
          ok: false,
          message: 'The operation could not be completed. Contact your administrator.',
        };
      }
    }
    return { ok: false, message, field: invalidField };
  }
}
