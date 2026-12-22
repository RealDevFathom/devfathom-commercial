import type { ActivityType } from '@/server/activity';

// Activity messages can retain record titles after a grant expires. Both feeds
// must filter by source before reading them, including historical transactions.
const sources = {
  project_created: 'projects',
  project_updated: 'projects',
  project_deleted: 'projects',
  project_member_added: 'projects',
  project_member_removed: 'projects',
  project_file_added: 'projects',
  task_created: 'projects',
  task_completed: 'projects',
  task_assigned: 'projects',
  note_created: 'notes',
  note_shared: 'notes',
  client_created: 'clients',
  client_deleted: 'clients',
  contract_created: 'clients',
  contract_updated: 'clients',
  contract_deleted: 'clients',
  invoice_created: 'finance',
  invoice_sent: 'finance',
  invoice_paid: 'finance',
  transaction_created: 'finance',
  meeting_joined: 'meetings',
  member_status_changed: 'hr',
} satisfies Record<ActivityType | 'transaction_created', string>;

export function visibleActivityTypes(isAdmin: boolean, granted: (key: string) => boolean) {
  return Object.entries(sources)
    .filter(([, key]) => granted(key) && (isAdmin || (key !== 'finance' && key !== 'clients')))
    .map(([type]) => type);
}
