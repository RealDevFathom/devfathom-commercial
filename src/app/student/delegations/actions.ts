'use server';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  consentFeeDelegation,
  DelegationError,
  revokeFeeDelegation,
} from '@/lib/university/delegation';
import { portalNotice } from '@/lib/university/portal-labels';
import { PortalError } from '@/lib/university/portal';
import { withDelegationSession } from './access';

export type DelegationState = { ok: boolean; message: string; field?: string; grantId?: string };

export async function saveDelegation(
  operation: 'consent' | 'revoke',
  urdu: boolean,
  _state: DelegationState,
  data: FormData
): Promise<DelegationState> {
  const t = (en: string, ur: string) => (urdu ? ur : en);
  try {
    const grant = await withDelegationSession(async (ctx) => {
      if (operation === 'revoke')
        return revokeFeeDelegation(ctx, z.string().min(1).max(150).parse(data.get('id')));
      if (operation !== 'consent') throw new DelegationError('Unknown delegation action.');
      return consentFeeDelegation(ctx, {
        email: data.get('email'),
        relationship: data.get('relationship'),
        permission: data.get('permission'),
        challanReference: data.get('challanReference') ?? undefined,
        endsOn: data.get('endsOn'),
        consent: data.get('consent'),
      });
    });
    revalidatePath('/student/delegations');
    return {
      ok: true,
      grantId: grant.id,
      message:
        operation === 'revoke'
          ? t('Access revoked.', 'رسائی ختم کر دی گئی۔')
          : t('Consent recorded.', 'رضامندی محفوظ ہو گئی۔'),
    };
  } catch (error) {
    if (error instanceof z.ZodError)
      return {
        ok: false,
        message: t(
          'Complete the form and confirm consent.',
          'تمام خانے مکمل کریں اور رضامندی کی تصدیق کریں۔'
        ),
        field: String(error.issues[0]?.path[0] ?? ''),
      };
    if (error instanceof DelegationError || error instanceof PortalError)
      return {
        ok: false,
        message: portalNotice(error.message, urdu ? 'ur' : 'en'),
        field: error instanceof DelegationError ? error.field : undefined,
      };
    throw error;
  }
}
