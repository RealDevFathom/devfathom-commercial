'use client';

import dynamic from 'next/dynamic';
import { useCallback, useState, type ComponentProps } from 'react';

const MedicineReferenceWorkbench = dynamic(
  () =>
    import('./medicine-reference-workbench').then((module) => module.MedicineReferenceWorkbench),
  {
    loading: () => (
      <p role="status" className="text-sm text-text-muted">
        Loading medicine reference tools…
      </p>
    ),
  }
);

export function MedicineReferenceDisclosure(
  props: ComponentProps<typeof MedicineReferenceWorkbench>
) {
  const [requested, setRequested] = useState(false);

  // Native details can open before hydration. Keep the workbench mounted after
  // first use so collapsing it preserves the selected file and unsaved mapping.
  const requestIfOpen = useCallback((details: HTMLDetailsElement | null) => {
    if (details?.open) setRequested(true);
  }, []);

  return (
    <details
      className="rounded-md border border-border bg-surface-card p-6"
      ref={requestIfOpen}
      onToggle={(event) => requestIfOpen(event.currentTarget)}
    >
      <summary className="min-h-11 cursor-pointer font-semibold focus-visible:outline-2 focus-visible:outline-ring">
        Medicine reference connectors
      </summary>
      {requested && <MedicineReferenceWorkbench {...props} />}
    </details>
  );
}
