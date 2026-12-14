'use client';

import { startTransition, useActionState, useEffect, useId, useRef, type ReactNode } from 'react';

type Refusal = { message: string };

export type FinanceDraftAction = {
  (data: FormData): Promise<void>;
  (data: FormData, inline: true): Promise<Refusal>;
};

export function FinanceDraftForm({
  performAction,
  className,
  children,
}: {
  performAction: FinanceDraftAction;
  className: string;
  children: ReactNode;
}) {
  const [refusal, submit, pending] = useActionState<Refusal | null, FormData>(
    (_, data) => performAction(data, true),
    null
  );
  const errorRef = useRef<HTMLDivElement>(null);
  const errorId = useId();

  useEffect(() => {
    if (refusal) errorRef.current?.focus();
  }, [refusal]);

  return (
    <form
      action={performAction}
      onSubmit={(event) => {
        event.preventDefault();
        if (pending) return;
        const data = new FormData(event.currentTarget);
        // A resolved native React form action resets uncontrolled fields, including
        // the Studio Select bridge. Dispatch separately so a refusal leaves them alone.
        startTransition(() => submit(data));
      }}
      className={className}
      aria-describedby={refusal ? errorId : undefined}
      aria-busy={pending}
    >
      {refusal ? (
        <div
          ref={errorRef}
          id={errorId}
          role="alert"
          tabIndex={-1}
          className="col-span-full rounded-[var(--radius-sm)] border border-destructive bg-destructive-subtle p-4 text-sm text-destructive-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {refusal.message}
        </div>
      ) : null}
      <fieldset disabled={pending} className="contents">
        {children}
      </fieldset>
    </form>
  );
}
