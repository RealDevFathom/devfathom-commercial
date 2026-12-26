import 'server-only';
import { academicsOffice } from '@/lib/university/academics';
import {
  bindOfficeScope,
  canAccessOffice,
  type StaffContext,
  UniversityAccessError,
  withUniversityStaff,
} from '@/lib/university/access';

export function withInstructor<T>(run: (ctx: StaffContext) => Promise<T>) {
  return withUniversityStaff(async (ctx) => {
    if (ctx.roleKey !== 'university-instructor' || !canAccessOffice(ctx, academicsOffice))
      throw new UniversityAccessError();
    await bindOfficeScope(ctx, academicsOffice);
    return run(ctx);
  });
}
