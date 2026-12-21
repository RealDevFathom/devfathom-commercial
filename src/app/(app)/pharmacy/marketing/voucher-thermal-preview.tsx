'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';

export function VoucherThermalPreview({ slip, expiresAt }: { slip: string; expiresAt: number }) {
  const id = useId();
  const preview = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [expired, setExpired] = useState(false);

  // Native Details hides its contents without unmounting them. Require a fresh
  // expiry check after collapse, including when the browser coalesces toggles.
  useEffect(() => {
    if (!open) return;
    const details = preview.current?.closest('details');
    if (!details) return;
    function handleToggle() {
      if (!details?.open || Date.now() >= expiresAt) setOpen(false);
    }
    details.addEventListener('toggle', handleToggle);
    return () => details.removeEventListener('toggle', handleToggle);
  }, [open, expiresAt]);

  // A voucher can outlive the browser's signed 32-bit timeout. Recheck the
  // absolute deadline after each interval and when a suspended tab resumes.
  useEffect(() => {
    if (!open) return;
    let timer: number;
    function checkExpiry() {
      window.clearTimeout(timer);
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        setOpen(false);
        setExpired(true);
        return;
      }
      timer = window.setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647));
    }
    checkExpiry();
    document.addEventListener('visibilitychange', checkExpiry);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', checkExpiry);
    };
  }, [open, expiresAt]);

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
      <div ref={preview} id={id} role="group" aria-label="Thermal voucher" hidden={!open}>
        {open && (
          <pre className="mt-2 box-content w-[32ch] rounded-xs border border-border-subtle bg-surface-card p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
            {slip}
          </pre>
        )}
      </div>
    </div>
  );
}
