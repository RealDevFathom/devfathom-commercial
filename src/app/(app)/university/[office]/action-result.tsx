import { Button } from '@/components/ui/button';
import type { OfficeResult } from '../actions';

export function ActionResult({ state, actionKey }: { state: OfficeResult; actionKey: string }) {
  const { download, table } = state;
  return (
    <>
      {state.message && !state.field && (
        <p
          id={actionKey + '-message'}
          tabIndex={-1}
          role={state.ok ? 'status' : 'alert'}
          className={state.ok ? 'text-sm font-medium' : 'text-sm text-destructive'}
        >
          {state.message}
        </p>
      )}
      {download && (
        <Button
          type="button"
          variant="outline"
          size="touch"
          className="h-auto min-h-11 w-fit max-w-full py-2 whitespace-normal wrap-anywhere"
          onClick={() => {
            const url = URL.createObjectURL(
              new Blob([download.content], { type: download.mimeType })
            );
            const link = document.createElement('a');
            link.href = url;
            link.download = download.name;
            link.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 1000);
          }}
        >
          Download {download.name}
        </Button>
      )}
      {download && actionKey === 'sign-payroll-export' && (
        <p className="text-sm text-text-muted">
          To get this file again, choose Download signed payroll and enter the same month.
        </p>
      )}
      {!!state.result?.length && (
        <dl className="grid min-w-0 gap-2 rounded-md bg-surface-sunken p-3 text-sm">
          {state.result.map((entry, index) => (
            <div key={index} className="min-w-0">
              <dt className="font-medium">{entry.label}</dt>
              <dd className="wrap-anywhere">{entry.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {table && (
        <div
          tabIndex={0}
          role="region"
          aria-label={table.caption}
          className="max-h-96 min-w-0 overflow-auto focus-visible:ring-2 focus-visible:ring-ring"
        >
          <table className="w-full text-left text-sm">
            <caption className="mb-2 text-left font-semibold">{table.caption}</caption>
            <thead className="sticky top-0 bg-surface-card">
              <tr>
                {table.columns.map((column, i) => (
                  <th
                    className={
                      'eyebrow px-2 py-3 whitespace-nowrap ' +
                      (table.numeric[i] ? 'text-right' : '')
                    }
                    key={column}
                    scope="col"
                  >
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, index) => (
                <tr className="border-t border-border-subtle hover:bg-surface-sunken" key={index}>
                  {row.map((cell, i) => (
                    <td
                      key={i}
                      className={
                        'px-2 py-3 whitespace-nowrap tabular-nums ' +
                        (table.numeric[i] ? 'text-right' : '')
                      }
                    >
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
