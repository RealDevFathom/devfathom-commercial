'use server';

import { refresh, revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { UniversityAccessError } from '@/lib/university/access';
import { LearningError, writeStaffCourse } from '@/lib/university/learning';
import { withInstructor } from './staff';

const errors = {
  UNAVAILABLE: 'Access to this course has changed. Reopen it from the teaching workspace.',
  INVALID: 'Check the required fields and the length of your text.',
  STALE: 'This record changed. Copy your text, then reload to review the latest version.',
  CLOSED: 'The term has closed. You can still read the course.',
  LIMIT: 'This section has reached its limit of 100 materials.',
};

type Target = { sectionId: string } & (
  | { action: 'draft'; kind: 'LESSON' | 'ASSIGNMENT'; clientRequestKey: string }
  | { action: 'edit' | 'publish'; itemId: string; revision: number }
  | { action: 'feedback'; submissionId: string; revision: number }
);

export async function saveMaterial(
  target: Target,
  _previous: string,
  data: FormData
): Promise<string> {
  let result;
  try {
    const fields =
      target.action === 'feedback'
        ? { feedback: data.get('feedback') }
        : target.action === 'publish'
          ? {}
          : { title: data.get('title'), body: data.get('body'), dueAt: data.get('dueAt') };
    result = await withInstructor((ctx) => writeStaffCourse(ctx, { ...target, ...fields }));
  } catch (error) {
    if (error instanceof UniversityAccessError) return errors.UNAVAILABLE;
    if (error instanceof LearningError) {
      if (error.code === 'INVALID') {
        if (target.action === 'publish' && data.get('reviews') === '1') {
          return 'Edit the draft and set a future deadline (Pakistan time) before publishing.';
        }
        if (data.has('dueAt')) {
          return 'Check the title and instructions, then set a future deadline (Pakistan time).';
        }
      }
      return errors[error.code];
    }
    return 'Could not confirm the change. Check the course before trying again.';
  }
  if (target.action === 'feedback') {
    refresh();
    return '';
  }
  const path = '/university/academics/sections/course';
  revalidatePath(path);
  const query = new URLSearchParams({ section: target.sectionId, item: result.id });
  if (target.action === 'publish' && data.get('reviews') === '1') query.set('reviews', '1');
  redirect(path + '?' + query.toString());
}
