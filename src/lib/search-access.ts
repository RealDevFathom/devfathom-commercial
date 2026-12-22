import {
  isModuleCompatibleWithVertical,
  isModuleGranted,
  type EntitlementView,
} from '@/lib/module-catalog';

export function getSearchCategoryAccess({
  vertical,
  enabledModules,
}: Pick<EntitlementView, 'vertical' | 'enabledModules'>) {
  const allowed = (key: string) =>
    isModuleCompatibleWithVertical({ key }, vertical) &&
    isModuleGranted(key, enabledModules, vertical);
  const projects = allowed('projects');

  return {
    projects,
    tasks: projects,
    clients: allowed('clients'),
    notes: allowed('notes'),
    team: allowed('hr'),
  };
}
