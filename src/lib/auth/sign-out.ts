import { signOut } from 'next-auth/react';
import posthog from 'posthog-js';
import { useEffect } from 'react';

import { clearCounterReadinessOkay } from '@/lib/pharmacy/counter-readiness-okay';
import { clearCounterShell } from '@/lib/pharmacy/counter-shell';
import { clearAllDayCloseDrafts } from '@/lib/pharmacy/day-close-draft-keys';

type AnalyticsUser = {
  /** The stable database id of the signed-in user. Never an email. */
  id: string | undefined;
  email?: string;
  name?: string;
  role?: string;
  organizationId?: string;
  isPlatformOperator?: boolean;
};

/** Ties everything PostHog records in this browser to the signed-in user. */
export function useIdentifyUser({
  id,
  email,
  name,
  role,
  organizationId,
  isPlatformOperator,
}: AnalyticsUser) {
  useEffect(() => {
    if (!id || !posthog.__loaded) return;
    // Another account was identified here and never signed out (expired session,
    // a second workspace): start clean so the two people are not joined.
    const previousId = posthog.get_property('$user_id');
    if (previousId && previousId !== id) posthog.reset();
    posthog.identify(id, {
      email,
      name,
      role,
      organization_id: organizationId,
      is_platform_operator: isPlatformOperator,
    });
  }, [id, email, name, role, organizationId, isPlatformOperator]);
}

/** Call on sign-out, so the next person at this browser is not recorded as this one. */
export function resetAnalyticsIdentity() {
  if (posthog.__loaded) posthog.reset();
}

/** Loaded only when signing out, so the counter store never weighs on other pages. */
async function clearOfflineCounterDrafts(): Promise<void> {
  try {
    const [
      { discardCounterDrafts },
      { readCounterEnrolmentMirror },
      { createCounterIndexedDbDriver },
    ] = await Promise.all([
      import('@/lib/pharmacy/counter-offline-session'),
      import('@/lib/pharmacy/counter-device-store'),
      import('@/lib/pharmacy/counter-offline-runtime'),
    ]);
    const enrolment = readCounterEnrolmentMirror();
    if (enrolment) await discardCounterDrafts(enrolment, createCounterIndexedDbDriver());
  } catch {
    // Never keeps anyone signed in.
  }
}

/**
 * Sign out of BOTH authentication and organization-selection state.
 *
 * On the shared host a half-finished login leaves a pending intent cookie. If
 * signing out only dropped the Auth.js session, the next person at the browser
 * could resume a workspace selection someone else's password unlocked. The
 * intent is invalidated server-side and its cookie cleared first, then the
 * session ends.
 *
 * The DELETE is best-effort: it is a no-op on hosts where no intent can exist,
 * and a network failure must never leave the user stuck signed in.
 */
export async function signOutEverything(callbackUrl = '/login') {
  // DEV-957: the offline counter page is stored for the person signed in now;
  // the next person at this computer must never be shown it. Never throws.
  const shellCleared = clearCounterShell();
  // DEV-957 phase 2: and an offline bill they were building is not left for the next
  // person. Queued sales stay: that money was taken and must still be sent.
  const draftsCleared = clearOfflineCounterDrafts();
  clearAllDayCloseDrafts();
  // DEV-970: the next person (or the next sign-in) sees the counter's sale checks in full.
  clearCounterReadinessOkay();
  try {
    await fetch('/api/login', { method: 'DELETE', credentials: 'include' });
  } catch {
    // Ignore — the intent is single-use and expires in five minutes regardless.
  }
  await shellCleared;
  await draftsCleared;
  resetAnalyticsIdentity();
  await signOut({ callbackUrl });
}
