import { expect, it } from 'vitest';
import { recordingMoment } from './recording-moment';

const start = '2026-12-01T10:00:00.000Z';
const recording = { id: 'synthetic-recording', startedAt: start, durationSeconds: 120 };

it('plays from thirty seconds before the event through the following minute', () => {
  expect(recordingMoment([recording], new Date('2026-12-01T10:00:40Z'))).toEqual({
    recordingId: recording.id,
    start: '2026-12-01T10:00:10.000Z',
    seconds: 90,
    marker: 30,
  });
});

it('clamps the window at either recording boundary', () => {
  expect(recordingMoment([recording], new Date('2026-12-01T10:00:03Z'))).toMatchObject({
    start,
    marker: 3,
    seconds: 63,
  });
  expect(recordingMoment([recording], new Date('2026-12-01T10:01:59Z'))).toMatchObject({
    seconds: 31,
  });
});

it('requires coverage of the event itself, excluding the recording end', () => {
  expect(recordingMoment([recording], new Date('2026-12-01T10:02:00Z'))).toBeNull();
});
