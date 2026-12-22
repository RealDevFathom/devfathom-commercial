'use client';

import { useCallback, useState, type ComponentProps } from 'react';
import type { MedicineReferenceWorkbench } from './medicine-reference-workbench';

type WorkbenchComponent = typeof MedicineReferenceWorkbench;

export function MedicineReferenceDisclosure(props: ComponentProps<WorkbenchComponent>) {
  const [Workbench, setWorkbench] = useState<WorkbenchComponent | 'loading' | 'failed' | null>(
    null
  );

  // Native details can open before hydration. Check it when the ref attaches as
  // well as on toggle, and keep the loaded form mounted to preserve draft files.
  const requestIfOpen = useCallback(
    (details: HTMLDetailsElement | null) => {
      if (!details?.open || Workbench !== null) return;
      setWorkbench('loading');
      void import('./medicine-reference-workbench').then(
        (module) => setWorkbench(() => module.MedicineReferenceWorkbench),
        () => setWorkbench('failed')
      );
    },
    [Workbench]
  );

  return (
    <details
      className="rounded-md border border-border bg-surface-card p-6"
      ref={requestIfOpen}
      onToggle={(event) => requestIfOpen(event.currentTarget)}
    >
      <summary className="min-h-11 cursor-pointer font-semibold focus-visible:outline-2 focus-visible:outline-ring">
        Medicine reference connectors
      </summary>
      {Workbench === 'loading' && (
        <p role="status" className="text-sm text-text-muted">
          Loading medicine reference tools…
        </p>
      )}
      {Workbench === 'failed' && (
        <p role="alert" className="text-sm text-text-muted">
          The medicine reference tools could not load. Save any other changes and refresh the page.
        </p>
      )}
      {typeof Workbench === 'function' && <Workbench {...props} />}
    </details>
  );
}
