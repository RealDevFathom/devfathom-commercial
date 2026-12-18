'use client';

import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';

export function VoucherThermalPreview({ slip, expiresAt }: { slip: string; expiresAt: number }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [expired, setExpired] = useState(false);

  // The inline preview is the only output. No print job or redemption is submitted.
  return (
    <div
      onKeyDown={(event) => {
        if (event.key === 'Escape') setOpen(false);
      }}
    >
      <Button
        type="button"
        variant="outline"
        size="touch"
        aria-expanded={open}
        aria-controls={id}
        disabled={expired}
        onClick={() => {
          if (!open && Date.now() >= expiresAt) {
            setExpired(true);
            return;
          }
          setOpen(!open);
        }}
      >
        {open ? 'Cancel preview' : 'Thermal print preview'}
      </Button>
      {expired && <p role="status">Voucher expired. Refresh the list.</p>}
      <div id={id} hidden={!open}>
        {open && (
          <pre
            aria-label="Thermal voucher"
            className="mt-2 box-content w-[32ch] rounded-xs border border-border-subtle bg-surface-card p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
          >
            {slip}
          </pre>
        )}
      </div>
    </div>
  );
}
