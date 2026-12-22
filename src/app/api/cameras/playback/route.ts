import { z } from 'zod';
import { responseForPasswordChange } from '@/lib/auth/session-state';
import { cameraGatewayRuntime } from '@/lib/cameras/camera-gateway-runtime';
import { CameraTransportError } from '@/lib/cameras/mediamtx';
import { recordingMoment } from '@/lib/cameras/recording-moment';
import { playbackBranches, playbackState } from '@/lib/cameras/recording-playback';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { resolveTenantActor } from '@/lib/tenancy/tenant-actor';
import { workspaceTimezone } from '@/lib/timezone';

const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const source = z.enum(['audit', 'sale']);
const identifier = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const schema = z.object({ source, id: identifier, cameraId: identifier.optional() }).strict();
const denied = () =>
  Response.json({ message: 'You do not have access to this recording.' }, { headers, status: 403 });
const failed = () =>
  Response.json({ message: 'Playback is unavailable. Try again.' }, { headers, status: 503 });

// Visibility only. No camera list, tokens or upstream requests on page load.
export async function GET(request: Request) {
  try {
    const actor = await resolveTenantActor({ request });
    const kind = source.safeParse(new URL(request.url).searchParams.get('source'));
    const branches =
      actor && kind.success
        ? await withTenantDb(
            actor.organization.id,
            (db) => playbackBranches(db, actor, kind.data),
            { userId: actor.session.user.id }
          )
        : [];
    return Response.json({ branches }, { headers });
  } catch (error) {
    return responseForPasswordChange(error) ?? failed();
  }
}

// Each click authorizes exactly one bounded read. No reusable URL, browser
// credential or live-view grant can select a recording, path or arbitrary time.
export async function POST(request: Request) {
  const deadline = Date.now() + 30_000;
  if (
    request.headers.get('content-type') !== 'application/json' ||
    request.headers.get('x-camera-playback') !== '1' ||
    (request.headers.has('sec-fetch-site') &&
      request.headers.get('sec-fetch-site') !== 'same-origin')
  )
    return denied();
  try {
    const actor = await resolveTenantActor({ request });
    if (!actor?.session.user?.id || actor.support || actor.organization.isDemo) return denied();
    const result = schema.safeParse(await request.json().catch(() => null));
    if (!result.success) return denied();
    const input = result.data;
    const organizationId = actor.organization.id;
    const user = actor.session.user;
    const state = await withTenantDb(organizationId, (db) => playbackState(db, actor, input), {
      userId: user.id,
    });
    if (!state) return denied();
    const { camera, at, choices, branchId } = state;
    const details = {
      at: at.toISOString(),
      timeZone: workspaceTimezone(actor.organization.timezone),
      choices,
      cameraId: camera?.id,
      offset: camera?.offset ?? 0,
    };
    const unavailable = (message: string) => Response.json({ ...details, message }, { headers });
    if (!camera) return unavailable('This branch has no enabled camera on an active gateway.');
    if (cameraGatewayRuntime.mode !== 'mediamtx' || !camera.configured)
      return unavailable('Recording playback is not set up for this camera.');
    if (camera.retentionDays && at.getTime() < Date.now() - camera.retentionDays * 86_400_000)
      return unavailable(
        `This action is older than the recorder’s ${camera.retentionDays}-day retention period.`
      );

    // Keep recorder I/O outside both tenant transactions.
    let clip;
    let bytes: Uint8Array;
    try {
      const reader = cameraGatewayRuntime.transport.recordings(camera.scope, at);
      clip = recordingMoment(await reader.listRecordings(camera.id), at);
      if (!clip)
        return unavailable(
          'The recorder has no footage at this time. The camera may have been offline or the recording may have expired.'
        );
      bytes = await reader.getRecordingSegment(clip.recordingId, 'moment.mp4');
    } catch (error) {
      if (error instanceof CameraTransportError && error.code === 'unsupported-stream')
        return unavailable('The recorder could not supply a playable recording for this time.');
      return unavailable('The recorder is unavailable. Check its connection and try again.');
    }
    if (request.signal.aborted || Date.now() >= deadline) return denied();
    const { start, seconds, marker } = clip;
    const authorized = await withTenantDb(
      organizationId,
      async (db) => {
        // A slow read cannot outlive a revocation or be released before its log commits.
        const fresh = await playbackState(db, actor, { ...input, cameraId: camera.id });
        if (
          !fresh?.camera ||
          fresh.branchId !== branchId ||
          fresh.at.getTime() !== at.getTime() ||
          fresh.camera.scope.gatewayId !== camera.scope.gatewayId ||
          fresh.camera.scope.baseUrl !== camera.scope.baseUrl ||
          request.signal.aborted ||
          Date.now() >= deadline
        )
          return false;
        await db.auditLog.create({
          data: {
            organizationId,
            actorId: user.id,
            actorName: user.name,
            actorRole: user.role,
            source: 'REST_API',
            operation: 'READ',
            category: 'CAMERA',
            action: 'camera.playback',
            targetType: camera.scope.vertical === 'pharmacy' ? 'Camera' : 'RestaurantCamera',
            targetId: camera.id,
            targetLabel: camera.name,
            metadata: {
              branchId,
              source: input.source,
              sourceId: input.id,
              at: details.at,
              start,
              seconds,
              offset: camera.offset,
            },
          },
        });
        return true;
      },
      { userId: user.id }
    );
    if (!authorized || Date.now() >= deadline) return denied();
    const body = new FormData();
    body.set('moment', JSON.stringify({ ...details, seconds, marker }));
    body.set('video', new Blob([new Uint8Array(bytes)], { type: 'video/mp4' }), 'moment.mp4');
    return new Response(body, { headers });
  } catch (error) {
    return responseForPasswordChange(error) ?? failed();
  }
}
