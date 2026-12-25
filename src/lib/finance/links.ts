export const invoiceClientWithPrimaryContact = {
  select: {
    name: true,
    contacts: { where: { isPrimary: true }, take: 1, select: { name: true, email: true } },
  },
} as const;

// A conditional Prisma include can omit both the client and its contacts.
export function invoicePrimaryContact(
  client?: { name: string; contacts?: { name: string; email: string | null }[] } | null
) {
  return client?.contacts?.[0];
}

// The caller supplies the live grants, including token scopes on REST. Omit
// foreign keys as well as the expanded relation when access is unavailable.
export function financeLinks(clients: boolean, projects: boolean) {
  const summary = { select: { id: true, name: true } } as const;
  return {
    omit: { clientId: !clients, projectId: !projects },
    include: {
      client: clients ? summary : undefined,
      project: projects ? summary : undefined,
    },
  };
}
