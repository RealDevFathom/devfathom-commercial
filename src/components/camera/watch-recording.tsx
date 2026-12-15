'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { SelectField } from '@/components/ui/select-field';
import type { RecordingRequest, RecordingSource } from '@/lib/cameras/recording-playback';

const endpoint = '/api/cameras/playback';

export function usePlaybackBranches(source: RecordingSource, enabled = true) {
  const [branches, setBranches] = useState<string[]>([]);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void fetch(endpoint + '?source=' + source, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => (response.ok ? (await response.json()).branches : []))
      .then((ids) => {
        if (!controller.signal.aborted) setBranches(Array.isArray(ids) ? ids : []);
      })
      .catch(() => {
        if (!controller.signal.aborted) setBranches([]);
      });
    return () => controller.abort();
  }, [source, enabled]);
  return enabled ? branches : [];
}

type Details = {
  at: string;
  timeZone: string;
  choices: { id: string; name: string }[];
  cameraId?: string;
  offset: number;
};
type Clip = Details & { marker: number; seconds: number; url: string };
type View = { clip: Clip } | { message: string; details?: Details };

export function WatchRecording({ source, id }: RecordingRequest) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={<Button type="button" size="touch" variant="outline" className="print:hidden" />}
      >
        Watch recording
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Watch recording</DialogTitle>
          <DialogDescription>Each view is recorded in the audit log.</DialogDescription>
        </DialogHeader>
        {open && <RecordingSession key={id} source={source} id={id} />}
      </DialogContent>
    </Dialog>
  );
}

function RecordingSession({ source, id }: RecordingRequest) {
  const [selection, setSelection] = useState<{ cameraId?: string }>({});
  const [view, setView] = useState<View>();
  function load(cameraId?: string) {
    setView(undefined);
    setSelection({ cameraId });
  }
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      const response = await fetch(endpoint, {
        method: 'POST',
        cache: 'no-store',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'X-Camera-Playback': '1' },
        body: JSON.stringify({ source, id, ...selection }),
      });
      if (!response.ok) {
        if (response.status === 403 || response.status === 401)
          return { message: 'You do not have access to this recording.' };
        throw new Error();
      }
      if (response.headers.get('content-type')?.includes('application/json')) {
        const details = await response.json();
        return { message: String(details.message), details };
      }
      const data = await response.formData();
      const video = data.get('video');
      const moment = JSON.parse(String(data.get('moment')));
      if (!(video instanceof Blob) || video.type !== 'video/mp4' || controller.signal.aborted)
        throw new Error();
      url = URL.createObjectURL(video);
      timer = setTimeout(() => {
        if (url) URL.revokeObjectURL(url);
        setView({ message: 'This viewing session expired. Open the recording again to continue.' });
      }, 180_000);
      return { clip: { ...moment, url } };
    }
    void read()
      .then((next) => {
        if (!controller.signal.aborted) setView(next);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setView({ message: 'Playback is unavailable. Check your connection and retry.' });
      });
    return () => {
      controller.abort();
      clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
  }, [source, id, selection]);
  if (!view) return <p role="status">Checking access and looking for the recording…</p>;
  const details = 'clip' in view ? view.clip : view.details;
  return (
    <>
      {details && (
        <div className="min-w-0 space-y-2">
          <p className="text-sm tabular-nums">
            Action at{' '}
            {new Intl.DateTimeFormat('en-GB', {
              dateStyle: 'medium',
              timeStyle: 'medium',
              timeZone: details.timeZone,
            }).format(new Date(details.at))}{' '}
            · {details.timeZone}
          </p>
          {details.offset !== 0 && (
            <p className="text-sm text-text-muted">
              Recorder clock is {Math.abs(details.offset)} seconds{' '}
              {details.offset > 0 ? 'ahead' : 'behind'}. Playback is adjusted.
            </p>
          )}
          {details.choices.length > 1 ? (
            <label className="block space-y-1">
              <span>Camera</span>
              <SelectField
                aria-label="Camera"
                className="min-h-11 w-full"
                value={details.cameraId}
                onChange={(e) => load(e.target.value)}
              >
                {details.choices.map((camera) => (
                  <option key={camera.id} value={camera.id}>
                    {camera.name}
                  </option>
                ))}
              </SelectField>
            </label>
          ) : (
            <p className="break-words">{details.choices[0]?.name}</p>
          )}
        </div>
      )}
      {'clip' in view ? (
        <Player clip={view.clip} />
      ) : (
        <>
          <p role="status">{view.message}</p>
          <Button
            type="button"
            size="touch"
            variant="outline"
            onClick={() => load(selection.cameraId)}
          >
            Retry
          </Button>
        </>
      )}
    </>
  );
}

function Player({ clip }: { clip: Clip }) {
  const video = useRef<HTMLVideoElement>(null);
  const [position, setPosition] = useState(0);
  const [failed, setFailed] = useState(false);
  function seek(to: number) {
    if (video.current) video.current.currentTime = Math.max(0, Math.min(clip.seconds, to));
  }
  if (failed)
    return (
      <p role="alert">
        This browser could not play the recording. Try another camera or ask the owner to check the
        recorder format.
      </p>
    );
  return (
    <div className="min-w-0 space-y-2">
      <video
        ref={video}
        autoPlay
        muted
        playsInline
        controls
        controlsList="nodownload noremoteplayback"
        disablePictureInPicture
        aria-label="Camera recording"
        src={clip.url}
        className="aspect-video w-full rounded-md bg-surface-sunken"
        onContextMenu={(e) => e.preventDefault()}
        onError={() => setFailed(true)}
        onTimeUpdate={(e) => setPosition(e.currentTarget.currentTime)}
      />
      <div className="relative flex min-h-11 items-center">
        <input
          type="range"
          className="w-full accent-primary focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="Recording timeline"
          min={0}
          max={clip.seconds}
          step="any"
          value={position}
          onChange={(e) => seek(e.currentTarget.valueAsNumber)}
        />
        <span
          aria-hidden
          className="pointer-events-none absolute h-8 w-0.5 bg-text-strong"
          style={{ left: (clip.marker / clip.seconds) * 100 + '%' }}
        />
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="touch"
          onClick={() => seek(position - 10)}
          disabled={position <= 0}
        >
          Back 10s
        </Button>
        <Button type="button" size="touch" onClick={() => seek(clip.marker)}>
          Action at {clip.marker}s
        </Button>
        <Button
          type="button"
          variant="outline"
          size="touch"
          onClick={() => seek(position + 10)}
          disabled={position >= clip.seconds}
        >
          Forward 10s
        </Button>
      </div>
    </div>
  );
}
