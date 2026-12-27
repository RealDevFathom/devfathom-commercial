import { TRPCError } from '@trpc/server';
import { ZodError } from 'zod';
import { bookingEngineSlug } from '@/lib/hotel/property';
import { readBoundedJson } from '@/lib/http/read-bounded-body';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { requestHost, resolveExplicitOrganizationByHost } from '@/lib/tenancy/host';
import { matchesTenantRequestOrigin } from '@/lib/tenancy/tenant-request-origin';
import { publicBooking, publicBookingAction } from '@/server/hotel-direct-booking';
import { privateDigest } from '@/server/hotel-guest-links';
import { captureServerEvent } from '@/lib/posthog-server';

const headers = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
};
function failure(status: number, error: string, retry?: number) {
  return Response.json(
    { error },
    { status, headers: { ...headers, ...(retry ? { 'Retry-After': String(retry) } : {}) } }
  );
}
const missing = () =>
  failure(404, 'This booking page or guest link is unavailable. Contact the property.');
const invalid = () => failure(400, 'Check your dates and guest details.');
const limited = (retry: number) =>
  failure(429, 'Too many attempts. Please wait before trying again.', retry);

export async function POST(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  if (!matchesTenantRequestOrigin(request))
    return failure(403, 'Open the link on the property’s booking site.');
  if (
    request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
  )
    return invalid();
  const slug = bookingEngineSlug.safeParse((await params).slug);
  if (!slug.success) return missing();
  try {
    const global = await rateLimit('hotel:direct:global', 600, 60_000);
    if (!global.ok) return limited(global.retryAfter);
    const host = requestHost(request);
    const ip = clientIp(request);
    const address = privateDigest(host + '|' + ip);
    const budget = await rateLimit(
      'hotel:direct:site:' + address,
      ip === 'unknown' ? 240 : 60,
      60_000
    );
    if (!budget.ok) return limited(budget.retryAfter);
    const body = await readBoundedJson(request, 8192).catch(() => null);
    if (!body || body.tooLarge) return invalid();
    const parsed = publicBookingAction.safeParse(body.value);
    if (!parsed.success) return invalid();
    const action = parsed.data;
    if (action.action === 'hold') {
      const holds = await rateLimit(
        'hotel:direct:holds:' + address,
        ip === 'unknown' ? 40 : 5,
        600_000
      );
      if (!holds.ok) return limited(holds.retryAfter);
      const guest = await rateLimit(
        'hotel:direct:guest:' + privateDigest(host + '|' + action.guest.email.toLowerCase()),
        4,
        600_000
      );
      if (!guest.ok) return limited(guest.retryAfter);
    } else if ('token' in action) {
      const links = await rateLimit('hotel:direct:link:' + privateDigest(action.token), 20, 60_000);
      if (!links.ok) return limited(links.retryAfter);
    }
    const organization = await resolveExplicitOrganizationByHost(host);
    if (!organization) return missing();
    const result = await publicBooking(organization, slug.data, action);
    if (action.action === 'hold') {
      await captureServerEvent('hotel_booking_hold_created', { organization_id: organization.id });
    }
    return Response.json(result, { headers });
  } catch (error) {
    if (error instanceof ZodError) return invalid();
    if (error instanceof RangeError)
      return failure(
        400,
        'This rate is unavailable for those dates. Choose different dates or another rate.'
      );
    if (error instanceof TRPCError) {
      if (['NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN', 'PRECONDITION_FAILED'].includes(error.code))
        return missing();
      if (error.code === 'BAD_REQUEST')
        return failure(
          400,
          'This rate cannot be booked for that party or length of stay. Try another option.'
        );
      if (error.code === 'CONFLICT')
        return failure(
          409,
          'The stay or price changed. Check availability again or contact the property.'
        );
    }
    // Do not log the payload, private link, query values or database exception.
    return failure(503, 'Booking is temporarily unavailable. Please try again.');
  }
}
