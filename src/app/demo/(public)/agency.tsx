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

const projects = [
  {
    type: 'Software',
    name: 'Booking redesign',
    assignment: {
      title: 'Assign the booking redesign',
      description:
        'Bluepeak wants customers to book a service in three steps. Choose who will lead the design.',
      tip: 'Compare the designers’ open tasks. Select a teammate to see the project summary update.',
    },
    team: [
      { name: 'Morgan Lee', initials: 'ML', role: 'Product designer', tasks: 2 },
      { name: 'Casey Shah', initials: 'CS', role: 'UX designer', tasks: 4 },
    ],
    review: {
      title: 'Review the booking flow',
      description:
        'The design is ready for review. Check off the remaining subtasks before moving it to Done.',
    },
    subtasks: ['Choose a service', 'Pick an available time', 'Confirm the booking'],
    billing: {
      description:
        'The redesign is complete. Choose which delivered work to include on this invoice.',
      tip: 'Leave the component library off this invoice to bill for it separately. Watch the total change.',
    },
    work: { label: 'Booking flow redesign', fee: 12000 },
    extra: { label: 'Component library', fee: 3000 },
    invoice: 'INV-2026-017',
  },
  {
    type: 'Marketing',
    name: 'Summer campaign',
    assignment: {
      title: 'Assign the summer campaign',
      description: 'Bluepeak wants more summer bookings. Choose who will lead the email campaign.',
      tip: 'Compare the team’s open tasks and choose a lead for the campaign.',
    },
    team: [
      { name: 'Noor Ahmed', initials: 'NA', role: 'Campaign strategist', tasks: 3 },
      { name: 'Sam Patel', initials: 'SP', role: 'Copywriter', tasks: 1 },
    ],
    review: {
      title: 'Review the campaign email',
      description: 'Check the message and make sure customers can book from the email.',
    },
    subtasks: ['Approve the subject line', 'Review the offer copy', 'Test the booking link'],
    billing: {
      description: 'The campaign is ready. Choose whether to bill the social ads with the email.',
      tip: 'Remove the social ad set to see the cost of the email campaign on its own.',
    },
    work: { label: 'Summer email campaign', fee: 4500 },
    extra: { label: 'Social ad set', fee: 1500 },
    invoice: 'INV-2026-018',
  },
];

const initialChecks = [true, true, false];
const usd = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
});

export function AgencyDemo() {
  const [step, setStep] = useState(0);
  const [project, setProject] = useState(projects[0]);
  const [assignee, setAssignee] = useState(project.team[0]);
  const [checked, setChecked] = useState(initialChecks);
  const [includeExtra, setIncludeExtra] = useState(true);
  const { subtasks, work, extra } = project;
  const count = checked.filter(Boolean).length;
  const total = usd.format(work.fee + (includeExtra ? extra.fee : 0));
  const steps: readonly DemoStep[] = [
    { label: 'Project', ...project.assignment, action: 'Assign task' },
    {
      label: 'Review',
      ...project.review,
      tip: 'The progress bar tracks the whole checklist. Reopen a completed item to see the count change.',
      action: 'Mark task done',
    },
    {
      label: 'Billing',
      title: 'Prepare the invoice',
      ...project.billing,
      action: 'Create draft invoice',
    },
    {
      label: 'Invoice',
      title: `Invoice ${project.invoice}`,
      description: 'The invoice is ready for review. No email has been sent to the client.',
      tip: 'Go back to Billing to change the line items and compare the new draft with this one.',
    },
  ];

  function selectProject(next: (typeof projects)[number]) {
    if (next === project) return;
    setProject(next);
    setAssignee(next.team[0]);
    setChecked(initialChecks);
    setIncludeExtra(true);
  }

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
            ['Project', project.name],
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
        <>
          <div role="group" aria-label="Project type" className="mb-4 flex flex-wrap gap-2">
            {projects.map((option) => (
              <Button
                key={option.type}
                size="touch"
                variant="outline"
                aria-pressed={project === option}
                className="flex-1 border-input aria-pressed:border-accent-brand aria-pressed:bg-surface-sunken sm:flex-none sm:min-w-32"
                onClick={() => selectProject(option)}
              >
                {project === option && <Check aria-hidden className="text-accent-brand" />}
                {option.type}
              </Button>
            ))}
          </div>
          <div role="group" aria-label="Assignee" className="space-y-3">
            {project.team.map((person) => (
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
                    {person.role} · {person.tasks} open {person.tasks === 1 ? 'task' : 'tasks'}
                  </span>
                </span>
                {assignee === person && <Check aria-hidden className="text-accent-brand" />}
              </Button>
            ))}
          </div>
        </>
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
          <SummaryRows rows={[[work.label, usd.format(work.fee)]]} />
          <label className="flex min-h-14 cursor-pointer items-center gap-3 border-y border-border-subtle text-sm hover:bg-surface-page">
            <Checkbox checked={includeExtra} onCheckedChange={setIncludeExtra} />
            {extra.label}
            <strong className="ml-auto tabular-nums">{usd.format(extra.fee)}</strong>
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
              [work.label, usd.format(work.fee)],
              ...(includeExtra ? [[extra.label, usd.format(extra.fee)] as [string, string]] : []),
              ['Total due', total],
            ]}
          />
        </>
      )}
    </Walkthrough>
  );
}
