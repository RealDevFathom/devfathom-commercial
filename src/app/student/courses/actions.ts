'use server';

import { revalidatePath } from 'next/cache';
import { LearningError, submitCourseWork } from '@/lib/university/learning';
import { PortalError } from '@/lib/university/portal';
import { withCourseSession } from './access';

type Result = LearningError['code'] | 'SESSION' | 'FAILED' | 'SAVED' | null;

export async function saveAnswer(
  sectionId: string,
  itemId: string,
  revision: number,
  _previous: Result,
  data: FormData
): Promise<Result> {
  try {
    await withCourseSession((ctx) =>
      submitCourseWork(ctx, { sectionId, itemId, revision, body: data.get('body') })
    );
    revalidatePath('/student/courses');
    return 'SAVED';
  } catch (error) {
    if (error instanceof LearningError) return error.code;
    if (error instanceof PortalError) return error.status === 401 ? 'SESSION' : 'UNAVAILABLE';
    return 'FAILED';
  }
}
