'use client';

import { useEntitlements } from '@/components/entitlements-provider';
import { trpc } from '@/lib/trpc';

export function useFinanceLinks() {
  const { enabledModules } = useEntitlements();
  const canLinkClients = enabledModules.includes('clients');
  const canLinkProjects = enabledModules.includes('projects');
  const clients = trpc.clients.getAll.useQuery(undefined, { enabled: canLinkClients });
  const projects = trpc.projects.getAll.useQuery(undefined, { enabled: canLinkProjects });
  return {
    canLinkClients,
    canLinkProjects,
    clients: canLinkClients ? clients.data : undefined,
    projects: canLinkProjects ? projects.data : undefined,
  };
}
