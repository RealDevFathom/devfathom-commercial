'use client';

import { useId, useRef, useState, useTransition } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import type { DomainCommand, DomainView } from '@/lib/pharmacy/store/domain/setup';

const instructions = {
  UNAVAILABLE: 'Domain setup is unavailable. Check your owner access and reload.',
  DISCONNECTED: 'Enter the address you want customers to use, without a protocol or path.',
  TXT_PENDING: 'Check the sample TXT record to see whether it matches this shop.',
  TXT_MISMATCH: 'The sample TXT record does not match. Check the name and value, then try again.',
  HTTPS_PENDING: 'The sample TXT record matches. HTTPS has not been confirmed.',
};

export function DomainSetupPanel({
  initial,
  submitAction,
}: {
  initial: DomainView;
  submitAction: (command: DomainCommand) => Promise<DomainView>;
}) {
  const [view, setView] = useState(initial);
  const [host, setHost] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [pending, startTransition] = useTransition();
  const id = useId();
  const disconnect = useRef<HTMLButtonElement>(null);

  function submit(command: DomainCommand) {
    startTransition(async () => {
      try {
        const next = await submitAction(command);
        setView(next);
        if (next.status !== 'DISCONNECTED' || !next.error) setHost('');
      } catch {
        // The command may have committed. Hide stale details until a fresh owner read.
        setView({ status: 'UNAVAILABLE' });
      }
      setConfirming(false);
    });
  }

  function cancel() {
    setConfirming(false);
    disconnect.current?.focus();
  }

  const error = view.status === 'DISCONNECTED' && view.error;
  const claimId = 'claimId' in view ? view.claimId : undefined;
  const help =
    view.status === 'UNAVAILABLE' && claimId
      ? 'This domain is unavailable. Disconnect it to prepare another domain.'
      : instructions[view.status];
  return (
    <SectionCard
      eyebrow="Online shop"
      title="Shop domain"
      actions={view.status !== 'UNAVAILABLE' ? <StatusPill status="Shop off" /> : null}
    >
      <div
        className="space-y-4 text-sm [&_button]:transition-transform motion-reduce:[&_button]:transition-none"
        aria-busy={pending}
      >
        <p className="text-text-muted">
          Preview only. Do not publish sample records or change DNS.
        </p>
        <div role="status" className="space-y-2">
          <StatusPill
            status={view.status.replaceAll('_', ' ')}
            tone={
              view.status === 'TXT_MISMATCH' || view.status === 'UNAVAILABLE' ? 'danger' : 'info'
            }
          />
          {'host' in view && <p className="font-semibold break-all">{view.host}</p>}
          <p id={id + '-help'}>{pending ? 'Updating preview…' : help}</p>
        </div>
        {view.status === 'DISCONNECTED' && (
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              submit({ action: 'connect', host });
            }}
          >
            <label htmlFor={id} className="block font-semibold">
              Pharmacy-owned domain
            </label>
            <Input
              id={id}
              className="h-11 rounded-control!"
              value={host}
              onChange={(event) => {
                setHost(event.target.value);
                if (error) setView({ status: 'DISCONNECTED' });
              }}
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
              placeholder="shop.example.test"
              disabled={pending}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? id + '-error' : id + '-help'}
              required
            />
            {error && (
              <p id={id + '-error'} role="alert" className="text-destructive">
                {error === 'INVALID_HOST'
                  ? 'Use a valid domain you own, such as shop.example.test.'
                  : 'This domain is unavailable. Try another domain.'}
              </p>
            )}
            <Button
              type="submit"
              size="touch"
              className="disabled:bg-muted disabled:text-text-muted disabled:opacity-100 disabled:shadow-none"
              disabled={pending || !host}
            >
              Prepare domain
            </Button>
          </form>
        )}
        {'record' in view && (
          <dl className="space-y-2 rounded-sm bg-muted p-3">
            <dt className="font-semibold">TXT record name</dt>
            <dd className="font-mono text-xs break-all">{view.record.name}</dd>
            <dt className="font-semibold">TXT value</dt>
            <dd className="font-mono text-xs break-all">{view.record.value}</dd>
          </dl>
        )}
        {claimId && (
          <div
            className="space-y-3"
            onKeyDown={(event) => {
              if (confirming && !pending && event.key === 'Escape') cancel();
            }}
          >
            <div className="flex flex-wrap gap-3">
              {view.status !== 'UNAVAILABLE' && (
                <Button
                  size="touch"
                  disabled={pending || confirming}
                  onClick={() => submit({ action: 'check', claimId })}
                >
                  Check TXT
                </Button>
              )}
              <Button
                ref={disconnect}
                size="touch"
                variant="outline"
                disabled={pending}
                aria-expanded={confirming}
                onClick={() => setConfirming(!confirming)}
              >
                Disconnect
              </Button>
            </div>
            {confirming && (
              <div className="space-y-3 border-t pt-3">
                <p>
                  Disconnect this domain? This discards the sample record and leaves DNS unchanged.
                </p>
                <div className="flex flex-wrap gap-3">
                  <Button size="touch" variant="outline" disabled={pending} onClick={cancel}>
                    Keep domain
                  </Button>
                  <Button
                    size="touch"
                    variant="destructive"
                    disabled={pending}
                    onClick={() => submit({ action: 'disconnect', claimId, confirmed: true })}
                  >
                    Confirm disconnect
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </SectionCard>
  );
}
