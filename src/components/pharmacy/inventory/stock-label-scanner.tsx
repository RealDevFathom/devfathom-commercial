'use client';

import { Camera, ImagePlus, ScanText } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { BATCH_PATTERN, minorToRupees, rupeesToMinor } from '@/lib/pharmacy/pack-photo-receiving';
import { PHOTO_TYPES, preparedPhoto } from '@/lib/pharmacy/prepare-pack-photo';
import { isValidStockGtin } from '@/lib/pharmacy/stock-gtin';
import { readPrintedExpiry } from '@/lib/pharmacy/unrecorded-batch';
import { trpc } from '@/lib/trpc';

type Draft = { batch: string; expiry: string; price: string; gtin: string };
type Props = { branchId: string } & (
  | { mode: 'search'; onSearch: (term: string) => void }
  | {
      mode: 'fill';
      medicineName: string;
      batch: string;
      expiry: string;
      onFill: (fields: Pick<Draft, 'batch' | 'expiry'>) => void;
    }
);
const fields = {
  batch: { label: 'Batch or lot', max: 120 },
  expiry: { label: 'Expiry', max: 10 },
  price: { label: 'MRP per pack (PKR)', max: 12 },
  gtin: { label: 'GTIN', max: 14 },
} as const;

export function StockLabelScanner(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button type="button" size="touch" variant="outline" />}>
        <ScanText aria-hidden="true" /> Scan pack label
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] min-w-0 overflow-y-auto sm:max-w-xl">
        <DialogHeader className="pr-7">
          <DialogTitle>Scan pack label</DialogTitle>
          <DialogDescription>
            {props.mode === 'fill' ? 'Check the pack for ' + props.medicineName + '. ' : ''}
            Photograph one printed label in good light. Include the digits below the barcode. Keep
            patient details out of the photo.
          </DialogDescription>
        </DialogHeader>
        {open && <ScanReview {...props} close={() => setOpen(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function PhotoButton({
  camera = false,
  primary = false,
  busy,
  onFile,
}: {
  camera?: boolean;
  primary?: boolean;
  busy: boolean;
  onFile: (file: File) => Promise<void>;
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div>
      <input
        hidden
        type="file"
        ref={ref}
        capture={camera ? 'environment' : undefined}
        accept={PHOTO_TYPES.join(',')}
        aria-label={camera ? 'Camera image' : 'Pack photo'}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void onFile(file);
        }}
      />
      <Button
        type="button"
        size="touch"
        variant={primary ? 'default' : 'outline'}
        disabled={busy}
        onClick={() => ref.current?.click()}
      >
        {camera ? (
          <>
            <Camera aria-hidden="true" /> Take photo
          </>
        ) : (
          <>
            <ImagePlus aria-hidden="true" /> Choose photo
          </>
        )}
      </Button>
    </div>
  );
}

function ScanReview(props: Props & { close: () => void }) {
  const id = useId();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [preview, setPreview] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState('');
  const [checked, setChecked] = useState(false);
  const [warning, setWarning] = useState('');
  // Closing the dialog or changing branch discards the image and the draft.
  const current = useRef(0);
  useEffect(
    () => () => {
      current.current++;
    },
    []
  );
  const scan = trpc.pharmacyInventory.readStockLabel.useMutation({ gcTime: 0, retry: false });
  async function read(file: File) {
    const request = ++current.current;
    setBusy(true);
    setMessage('');
    setWarning('');
    setPreview('');
    setDraft(null);
    setChecked(false);
    setCopied('');
    let prepared = false;
    try {
      const photo = await preparedPhoto(file);
      if (request !== current.current) return;
      prepared = true;
      setPreview('data:' + photo.contentType + ';base64,' + photo.dataBase64);
      const result = await scan.mutateAsync({ branchId: props.branchId, photo });
      if (request !== current.current) return;
      const values = {
        batch: result.batch ?? '',
        expiry: result.expiry ?? '',
        price: result.priceMinor === null ? '' : minorToRupees(result.priceMinor),
        gtin: result.gtin ?? '',
      };
      setDraft(values);
      const count = Object.values(values).filter(Boolean).length;
      setWarning(
        [
          !count
            ? 'No fields were clear. Try a closer photo or type the details.'
            : count < 4
              ? 'Some fields were unclear. Check the blank fields on the pack.'
              : '',
          result.invalidGtin ? 'The GTIN failed its check digit. Enter it from the pack.' : '',
          result.serialPrinted
            ? 'For a serialized pack, scan its 2D code separately at Goods in.'
            : '',
        ]
          .filter(Boolean)
          .join(' ')
      );
    } catch (error) {
      if (request !== current.current) return;
      const code = (error as { data?: { code?: string } } | null)?.data?.code;
      if (!prepared)
        setMessage('Choose a clear JPEG, PNG or WebP photo that this device can open.');
      else if (code === 'FORBIDDEN' || code === 'NOT_FOUND' || code === 'UNAUTHORIZED')
        setMessage('Check your inventory access and selected branch before scanning.');
      else if (code === 'TOO_MANY_REQUESTS')
        setMessage('Too many scans. Wait a minute or enter the details by hand.');
      else if (code === 'SERVICE_UNAVAILABLE')
        setMessage('The label reader is unavailable. Try again or enter the details by hand.');
      else setMessage('Could not read the pack. Try another photo or enter the details by hand.');
    } finally {
      if (request === current.current) {
        setBusy(false);
        scan.reset();
      }
    }
  }
  const batch = draft?.batch.trim() ?? '';
  const expiry = draft?.expiry.trim() ?? '';
  const gtin = draft?.gtin.trim() ?? '';
  const price = draft?.price.trim() ?? '';
  const errors = {
    batch: batch && !BATCH_PATTERN.test(batch) ? 'Check the batch number.' : '',
    expiry:
      expiry && !readPrintedExpiry(expiry) ? 'Enter a real date as YYYY-MM or YYYY-MM-DD.' : '',
    gtin: gtin && !isValidStockGtin(gtin) ? 'Check all digits, including the last one.' : '',
    price:
      price && !rupeesToMinor(price) ? 'Enter a positive price with up to two decimal places.' : '',
  };
  const conflict =
    props.mode === 'fill' &&
    ((props.batch && batch && props.batch !== batch) ||
      (props.expiry && expiry && props.expiry !== expiry));
  async function copy() {
    const lines = (Object.keys(fields) as (keyof Draft)[]).flatMap((key) => {
      const value = draft?.[key].trim();
      return value ? [fields[key].label + '\t' + value] : [];
    });
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopied('Details copied.');
    } catch {
      setCopied('Select the text in each field to copy it manually.');
    }
  }

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap gap-2">
        <PhotoButton camera primary={!preview} busy={busy} onFile={read} />
        <PhotoButton busy={busy} onFile={read} />
      </div>
      {preview && (
        // The source is an in-memory, re-encoded photograph. It must never go to an image proxy.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={preview}
          alt="Pack label for comparison"
          className="max-h-44 w-full rounded-sm bg-surface-sunken object-contain"
        />
      )}
      {busy && <p role="status">Reading the pack label…</p>}
      {message && (
        <p role="alert" className="text-destructive">
          {message}
        </p>
      )}
      {!draft && !busy && (
        <p className="text-text-muted">
          Reads batch, expiry, retail price and GTIN on your pharmacy server. The photo is discarded
          after reading.
        </p>
      )}
      {draft && (
        <>
          <p role="status" className="text-text-body">
            Check each value against the pack. No stock or prices have changed.
            {warning && <span className="mt-1 block text-warning">{warning}</span>}
            {props.mode === 'search' && batch.length > 100 && (
              <span className="mt-1 block text-warning">
                Search accepts up to 100 characters. Use part of the batch number or search by GTIN.
              </span>
            )}
          </p>
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            {(Object.keys(fields) as (keyof Draft)[]).map((key) => (
              <div key={key} className="min-w-0">
                <label htmlFor={id + key} className="font-medium">
                  {fields[key].label}
                </label>
                <Input
                  id={id + key}
                  className="mt-1 h-11 rounded-control! tabular-nums"
                  autoComplete="off"
                  inputMode={key === 'price' ? 'decimal' : key === 'gtin' ? 'numeric' : 'text'}
                  value={draft[key]}
                  maxLength={fields[key].max}
                  placeholder={key === 'expiry' ? 'YYYY-MM or YYYY-MM-DD' : 'Check pack'}
                  aria-invalid={!!errors[key]}
                  aria-describedby={errors[key] ? id + key + 'error' : undefined}
                  onChange={(event) => {
                    setDraft({ ...draft, [key]: event.target.value });
                    setCopied('');
                    setChecked(false);
                  }}
                />
                {errors[key] && (
                  <p className="mt-1 text-destructive" id={id + key + 'error'}>
                    {errors[key]}
                  </p>
                )}
              </div>
            ))}
          </div>
          {props.mode === 'fill' &&
            (conflict ? (
              <p role="alert" className="text-destructive">
                The batch or expiry differs from this lot. Check the pack before continuing.
              </p>
            ) : (
              <label className="flex min-h-11 items-center gap-2">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(event) => setChecked(event.target.checked)}
                />
                I checked this pack against the selected lot. Only blank batch and expiry fields
                will be filled.
              </label>
            ))}
          <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-4">
            {props.mode === 'search' ? (
              <>
                <Button
                  type="button"
                  size="touch"
                  disabled={!batch || !!errors.batch || batch.length > 100}
                  onClick={() => {
                    props.onSearch(batch);
                    props.close();
                  }}
                >
                  Search by batch
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="touch"
                  disabled={!gtin || !!errors.gtin}
                  onClick={() => {
                    props.onSearch(gtin);
                    props.close();
                  }}
                >
                  Search by GTIN
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="touch"
                disabled={
                  !checked ||
                  !!conflict ||
                  !!errors.batch ||
                  !!errors.expiry ||
                  !((batch && !props.batch) || (expiry && !props.expiry))
                }
                onClick={() => {
                  props.onFill({ batch, expiry });
                  props.close();
                }}
              >
                Fill missing fields
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="touch"
              disabled={!(batch || expiry || gtin || price) || Object.values(errors).some(Boolean)}
              onClick={copy}
            >
              Copy details
            </Button>
          </div>
          {copied && <p role="status">{copied}</p>}
        </>
      )}
    </div>
  );
}
