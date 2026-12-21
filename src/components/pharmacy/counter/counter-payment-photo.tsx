'use client';

import { type ChangeEvent, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

type Photo = { attached: boolean; editable: boolean };
const photoTypes = 'image/jpeg,image/png,image/webp';

export function CounterPaymentPhoto({
  tenderId,
  dayClosed = false,
  onSaved,
}: {
  tenderId: string;
  dayClosed?: boolean;
  onSaved: () => void;
}) {
  const inputId = useId();
  const hintId = useId();
  const camera = useRef<HTMLInputElement>(null);
  const query = '?tender=' + encodeURIComponent(tenderId);
  const path = '/api/pharmacy/payment-photo';
  const [photo, setPhoto] = useState<Photo | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState(false);
  async function load() {
    setError('');
    setPending(true);
    try {
      const result = await fetch(path + query + '&status=1', { cache: 'no-store' });
      if (!result.ok) throw new Error();
      setPhoto(await result.json());
    } catch {
      setError('Payment photo unavailable for this account.');
    } finally {
      setPending(false);
    }
  }
  async function save(file: File | null) {
    if (pending || dayClosed || !photo?.editable) return;
    const data = new FormData();
    if (file) data.set('file', file);
    else data.set('operation', 'remove');
    setPending(true);
    setError('');
    setRemoving(false);
    try {
      const response = await fetch(path + '/upload' + query, { method: 'POST', body: data });
      if (!response.ok) {
        if (response.status === 409) setPhoto({ ...photo, editable: false });
        setError(
          [409, 413, 415].includes(response.status)
            ? await response.text()
            : 'The photo could not be saved. Check access and try again.'
        );
        return;
      }
      setPhoto({ ...photo, attached: Boolean(file) });
      onSaved();
    } catch {
      setError('Check your connection and reopen the photo to confirm the change.');
    } finally {
      setPending(false);
    }
  }
  function choosePhoto(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (file) void save(file);
  }
  return (
    <details
      className="min-w-0 basis-full space-y-2 text-sm print:hidden"
      onToggle={(event) => {
        // A status read during a save can restore stale controls and unlock a second write.
        if (pending) return;
        setPhoto(null);
        if (event.currentTarget.open) void load();
        else setRemoving(false);
      }}
    >
      <summary className="min-h-11 cursor-pointer py-3 font-semibold">
        Payment photo (optional)
      </summary>
      {pending && <p role="status">Checking payment photo…</p>}
      {error && <p role="alert">{error}</p>}
      {photo && (
        <>
          {photo.attached && (
            <a
              href={path + query}
              className="inline-block min-h-11 py-3 underline"
              target="_blank"
              rel="noopener noreferrer"
            >
              View photo (new tab)
            </a>
          )}
          {photo.editable && !dayClosed ? (
            <>
              <Label htmlFor={inputId}>{photo.attached ? 'Replace photo' : 'Add photo'}</Label>
              <p id={hintId}>
                Use a JPEG, PNG or WebP up to 10 MB. Cover card numbers and security codes first.
              </p>
              <div className="flex flex-wrap gap-2">
                <Input
                  id={inputId}
                  className="min-h-11 grow basis-56"
                  type="file"
                  accept={photoTypes}
                  aria-describedby={hintId}
                  disabled={pending}
                  onChange={choosePhoto}
                />
                <input
                  hidden
                  ref={camera}
                  type="file"
                  aria-label="Payment photo from rear camera"
                  capture="environment"
                  accept={photoTypes}
                  disabled={pending}
                  onChange={choosePhoto}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="touch"
                  aria-label="Take photo with rear camera"
                  aria-describedby={hintId}
                  disabled={pending}
                  onClick={() => camera.current?.click()}
                >
                  Take photo
                </Button>
              </div>
              {photo.attached && (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={pending}
                  onClick={() => (removing ? void save(null) : setRemoving(true))}
                >
                  {removing ? 'Confirm removal' : 'Remove photo'}
                </Button>
              )}
              {removing && (
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  onClick={() => setRemoving(false)}
                >
                  Cancel
                </Button>
              )}
            </>
          ) : (
            <p>
              The day is closed. {photo.attached ? 'Photo is read-only.' : 'No photo attached.'}
            </p>
          )}
        </>
      )}
    </details>
  );
}
