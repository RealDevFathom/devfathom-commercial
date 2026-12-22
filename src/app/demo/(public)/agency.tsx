'use client';

import { useState } from 'react';
import { Check, ListChecks } from 'lucide-react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Eyebrow } from '@/components/ui/eyebrow';
import { Progress } from '@/components/ui/progress';
import { Stat } from '@/components/ui/stat';
import { StatusPill } from '@/components/ui/status-pill';
import { SummaryRows, Walkthrough, type DemoStep } from './walkthrough';

const steps: readonly DemoStep[] = [
  {
    label: 'Project',
    title: 'Assign the booking redesign',
    description:
      'Bluepeak wants customers to book a service in three steps. Choose who will lead the design.',
    tip: 'Compare the designers’ open tasks. Select a teammate to see the project summary update.',
    action: 'Assign task',
  },
  {
    label: 'Review',
    title: 'Review the booking flow',
    description:
      'The design is ready for review. Check off the remaining subtasks before moving it to Done.',
    tip: 'The progress bar tracks the whole checklist. Reopen a completed item to see the count change.',
    action: 'Mark task done',
  },
  {
    label: 'Billing',
    title: 'Prepare the invoice',
    description:
      'The redesign is complete. Choose which delivered work to include on this invoice.',
    tip: 'Leave the component library off this invoice to bill for it separately. Watch the total change.',
    action: 'Create draft invoice',
  },
  {
    label: 'Invoice',
    title: 'Invoice INV-2026-017',
    description: 'The invoice is ready for review. No email has been sent to the client.',
    tip: 'Go back to Billing to change the line items and compare the new draft with this one.',
  },
];

const designers = [
  { name: 'Morgan Lee', initials: 'ML', role: 'Product designer', tasks: 2 },
  { name: 'Casey Shah', initials: 'CS', role: 'UX designer', tasks: 4 },
];
const subtasks = ['Choose a service', 'Pick an available time', 'Confirm the booking'];
const redesignFee = 12000;
const libraryFee = 3000;
const usd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
});

export function AgencyDemo() {
  const [step, setStep] = useState(0);
  const [assignee, setAssignee] = useState(designers[0]);
  const [checked, setChecked] = useState([true, true, false]);
  const [includeLibrary, setIncludeLibrary] = useState(true);
  const count = checked.filter(Boolean).length;
  const total = usd.format(redesignFee + (includeLibrary ? libraryFee : 0));

  return (
    <Walkthrough
      vertical="agency"
      steps={steps}
      step={step}
      onStep={setStep}
      blocked={
        step === 1 && count < subtasks.length
          ? 'Complete all three subtasks to finish the review.'
          : undefined
      }
      summaryTitle="Project summary"
      summary={
        <SummaryRows
          rows={[
            ['Client', 'Bluepeak'],
            ['Assignee', assignee.name],
            [
              'Task status',
              <StatusPill
                key="status"
                status={step === 0 ? 'To do' : step === 1 ? 'In review' : 'Done'}
              />,
            ],
            step < 2
              ? ['Subtasks', `${step === 0 ? 0 : count} of 3 done`]
              : ['Invoice total', total],
          ]}
        />
      }
    >
      {step === 0 && (
        <div role="group" aria-label="Assignee" className="space-y-3">
          {designers.map((person) => (
            <Button
              key={person.name}
              size="touch"
              variant="outline"
              aria-pressed={assignee === person}
              className="h-auto w-full justify-start gap-3 border-input p-3 text-left whitespace-normal aria-pressed:border-accent-brand aria-pressed:bg-surface-sunken"
              onClick={() => setAssignee(person)}
            >
              <Avatar aria-hidden size="lg">
                <AvatarFallback>{person.initials}</AvatarFallback>
              </Avatar>
              <span className="mr-auto">
                <span className="block text-base">{person.name}</span>
                <span className="block font-normal text-text-muted">
                  {person.role} · {person.tasks} open tasks
                </span>
              </span>
              {assignee === person && <Check aria-hidden className="text-accent-brand" />}
            </Button>
          ))}
        </div>
      )}
      {step === 1 && (
        <>
          <div className="mb-3 flex items-center gap-2 text-sm font-semibold">
            <ListChecks aria-hidden size={18} /> {assignee.name} · {count} of 3 done
          </div>
          <Progress
            aria-label="Completed subtasks"
            className="mb-3"
            value={(count / subtasks.length) * 100}
          />
          {subtasks.map((title, index) => (
            <label
              key={title}
              className="flex min-h-12 cursor-pointer items-center gap-3 border-b border-border-subtle text-sm hover:bg-surface-page"
            >
              <Checkbox
                checked={checked[index]}
                onCheckedChange={(done) =>
                  setChecked(checked.map((value, i) => (i === index ? done : value)))
                }
              />
              {title}
            </label>
          ))}
        </>
      )}
      {step === 2 && (
        <>
          <SummaryRows rows={[['Booking flow redesign', usd.format(redesignFee)]]} />
          <label className="flex min-h-14 cursor-pointer items-center gap-3 border-y border-border-subtle text-sm hover:bg-surface-page">
            <Checkbox checked={includeLibrary} onCheckedChange={setIncludeLibrary} />
            Component library
            <strong className="ml-auto tabular-nums">{usd.format(libraryFee)}</strong>
          </label>
          <Stat className="mt-6" label="Invoice total" value={total} />
        </>
      )}
      {step === 3 && (
        <>
          <div className="mb-3 flex items-center justify-between gap-2">
            <Eyebrow>Bluepeak · USD</Eyebrow>
            <StatusPill status="Draft" />
          </div>
          <SummaryRows
            rows={[
              ['Booking flow redesign', usd.format(redesignFee)],
              ...(includeLibrary
                ? [['Component library', usd.format(libraryFee)] as [string, string]]
                : []),
              ['Total due', total],
            ]}
          />
        </>
      )}
    </Walkthrough>
  );
}
