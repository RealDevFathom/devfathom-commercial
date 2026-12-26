import 'server-only';
import { headers } from 'next/headers';
import type { UniversityContext } from '@/lib/university/office-types';
import { withLearner } from '@/lib/university/portal';

export async function withCourseSession<T>(work: (ctx: UniversityContext) => Promise<T>) {
  const request = new Request('https://portal.invalid', { headers: await headers() });
  return withLearner(request, 'university-academics', work);
}
