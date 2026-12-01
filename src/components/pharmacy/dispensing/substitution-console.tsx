'use client';

import { SelectField as StudioSelect } from '@/components/ui/select-field';

import { useId, useState } from 'react';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '@/server/routers/_app';
import { trpc } from '@/lib/trpc';
import { PageHeader } from '@/components/ui/page-header';
import { SectionCard } from '@/components/ui/section-card';
import { AccessDeniedState, Field, WorkspaceState, fieldClass, isAccessDenied } from './field';
import { SubstitutionForm, type SubstitutionValue } from './substitution-form';

type WorkspaceLine =
  inferRouterOutputs<AppRouter>['pharmacyDispensing']['substitutionWorkspace']['lines'][number];

function lineReference(item: WorkspaceLine) {
  const target = item.billReference
    ? `${item.billReference} · Line ${item.saleLineNumber}`
    : `Bill unavailable · Prescription line ${item.line.lineNumber}`;
  return `${target} · ${item.line.medicine.productName}`;
}

export function SubstitutionConsole() {
  const workspace = trpc.pharmacyDispensing.substitutionWorkspace.useQuery();
  const mutation = trpc.pharmacyDispensing.recordSubstitution.useMutation();
  const referenceId = useId();
  const [itemId, setItemId] = useState('');
  const item = workspace.data?.lines.find((entry) => entry.id === itemId);
  function submit(value: SubstitutionValue) {
    if (!item?.saleId || mutation.isPending) return;
    mutation.mutate({
      saleId: item.saleId,
      saleLineId: item.saleLineId,
      prescriptionLineId: item.prescriptionLineId,
      prescribedPresentationId: item.line.presentationId,
      ...value,
    });
  }
  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Pharmacy · Substitutions"
        heading="Substitution"
        description="Make prescribed-versus-supplied differences visible and record the patient conversation."
      />
      {workspace.isLoading ? (
        <WorkspaceState title="Loading eligible lines">
          Retrieving pharmacist-review lines.
        </WorkspaceState>
      ) : null}
      {workspace.error ? (
        isAccessDenied(workspace.error) ? (
          <AccessDeniedState title="You do not have substitution access">
            Substitution evidence is restricted to users holding the dispensing or Pharmacy Safety
            permission.
          </AccessDeniedState>
        ) : (
          <WorkspaceState title="Substitution workspace could not be loaded" tone="danger">
            {workspace.error.message}
          </WorkspaceState>
        )
      ) : null}
      {workspace.data ? (
        <SectionCard title="Record substitution" titleLevel={2} className="max-w-3xl">
          <div className="mb-5">
            <Field label="Prescription line">
              <StudioSelect
                className={fieldClass}
                value={itemId}
                disabled={mutation.isPending}
                onChange={(e) => {
                  if (mutation.isPending) return;
                  mutation.reset();
                  setItemId(e.target.value);
                }}
              >
                <option value="">
                  {workspace.data.canViewPatients
                    ? 'Select patient and medicine'
                    : 'Select medicine'}
                </option>
                {workspace.data.lines.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.line.prescription.patient
                      ? `${entry.line.prescription.patient.displayName} · `
                      : ''}
                    {lineReference(entry)} · {entry.line.presentation.presentation}
                  </option>
                ))}
              </StudioSelect>
            </Field>
            {item ? (
              <p id={referenceId} className="mt-2 break-all font-mono text-sm text-text-strong">
                {lineReference(item)}
              </p>
            ) : null}
            {workspace.data.canViewPatients ? null : (
              <p className="mt-2 text-sm text-text-muted">
                Patient names are hidden. Viewing patient records needs the prescriptions
                permission.
              </p>
            )}
          </div>
          {item && !workspace.data.canRecord ? (
            <WorkspaceState title="Review only">
              Recording substitution evidence needs the pharmacist dispensing permission.
            </WorkspaceState>
          ) : item?.saleId ? (
            <SubstitutionForm
              key={JSON.stringify([item.id, item.saleId, item.saleLineId, item.prescriptionLineId])}
              reviewItemId={item.id}
              labelledBy={referenceId}
              prescribed={{
                id: item.line.presentation.id,
                label: item.line.presentation.presentation,
              }}
              choices={item.line.medicine.presentations.map((presentation) => ({
                id: presentation.id,
                label: presentation.presentation,
              }))}
              pending={mutation.isPending}
              onSubmit={submit}
            />
          ) : item ? (
            <WorkspaceState title="Bill unavailable">
              Choose a line with a linked bill to record evidence.
            </WorkspaceState>
          ) : (
            <WorkspaceState title="Choose a prescription line">
              The supplied presentation and evidence fields will appear here. No substitution can be
              saved silently.
            </WorkspaceState>
          )}
          {mutation.error ? (
            <p role="alert" className="mt-3 text-sm text-destructive">
              {mutation.error.message}
            </p>
          ) : null}
          {mutation.isSuccess ? (
            <p role="status" className="mt-3 text-sm text-success">
              Substitution evidence recorded.
            </p>
          ) : null}
        </SectionCard>
      ) : null}
    </div>
  );
}
