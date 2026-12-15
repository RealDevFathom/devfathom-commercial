import type { CameraGatewayAdapter } from './camera-gateway';

type Recording = Awaited<ReturnType<CameraGatewayAdapter['listRecordings']>>[number];

export function recordingMoment(recordings: readonly Recording[], event: Date) {
  const at = event.getTime();
  for (const recording of recordings) {
    const from = Date.parse(recording.startedAt);
    const until = from + recording.durationSeconds * 1000;
    if (!(from <= at && at < until) || !Number.isFinite(until)) continue;
    const start = Math.max(from, at - 15_000);
    return {
      recordingId: recording.id,
      start: new Date(start).toISOString(),
      seconds: (Math.min(until, at + 60_000) - start) / 1000,
      marker: (at - start) / 1000,
    };
  }
  return null;
}
