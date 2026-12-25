/**
 * Available scopes — referenced in the UI for token creation.
 */
export const AVAILABLE_SCOPES = [
  { value: '*', label: 'Full Access', description: 'Read and write everything' },
  { value: 'tasks:read', label: 'Tasks (read)', description: 'Read tasks and boards' },
  { value: 'tasks:write', label: 'Tasks (write)', description: 'Create, update, delete tasks' },
  { value: 'projects:read', label: 'Projects (read)', description: 'Read projects' },
  { value: 'projects:write', label: 'Projects (write)', description: 'Create, update projects' },
  { value: 'clients:read', label: 'Clients (read)', description: 'Read client data' },
  { value: 'clients:write', label: 'Clients (write)', description: 'Create, update clients' },
  { value: 'team:read', label: 'Team (read)', description: 'Read team directory' },
  { value: 'finance:read', label: 'Finance (read)', description: 'Read transactions and invoices' },
  {
    value: 'finance:write',
    label: 'Finance (write)',
    description: 'Create, update transactions and invoices',
  },
  {
    value: 'university:integrations:read',
    label: 'University event delivery',
    description: 'Read assigned university event topics',
  },
  {
    value: 'university:integrations:write',
    label: 'University commands and acknowledgments',
    description: 'Submit assigned commands and acknowledge deliveries',
  },
  { value: 'meetings:read', label: 'Meetings (read)', description: 'Read meetings' },
  { value: 'meetings:write', label: 'Meetings (write)', description: 'Create, update meetings' },
] as const;
