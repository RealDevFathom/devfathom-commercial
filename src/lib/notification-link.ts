import { safeCallbackUrl } from '@/lib/auth/callback-url';

/** A linked notification stores its workspace path in the existing entity fields. */
export const NOTIFICATION_LINK_ENTITY = 'Link';

export function notificationHref({
  entityType,
  entityId,
}: {
  entityType?: string | null;
  entityId?: string | null;
}): string | undefined {
  if (entityType !== NOTIFICATION_LINK_ENTITY || !entityId) return;
  // Only use an already-canonical internal path. Reject the validator's fallback
  // for invalid input instead of silently linking the notification to the dashboard.
  return safeCallbackUrl(entityId) === entityId ? entityId : undefined;
}
