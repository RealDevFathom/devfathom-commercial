'use client';

import { useState } from 'react';
import { Check } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { StatusPill } from '@/components/ui/status-pill';
import { SummaryRows, Walkthrough, type DemoStep } from './walkthrough';

const sections = [
  { label: 'A', meeting: 'Wednesday · 9–10 am', seats: 6 },
  { label: 'B', meeting: 'Friday · 11 am–noon', seats: 0 },
  { label: 'C', meeting: 'Monday · 9–10 am', seats: 3 },
];
const pkr = (amount: number) => `PKR ${amount.toLocaleString('en-US')}`;
const fixedTuition = 12000;
const creditRate = 8000;

export function UniversityDemo() {
  const [step, setStep] = useState(0);
  const [section, setSection] = useState(sections[0]);
  const [seatOpened, setSeatOpened] = useState(false);
  const [split, setSplit] = useState(false);
  const conflict = section.label === 'C';
  const full = section.seats === 0;
  const waiting = full && !seatOpened;
  const credits = step === 0 || waiting ? 3 : 6;
  const total = fixedTuition + credits * creditRate;
  const steps: DemoStep[] = [
    {
      label: 'Course',
      title: 'Choose a section for CS102',
      description:
        'Amina is adding Discrete Mathematics. She already takes CS101 Programming on Mondays from 9 to 10 am.',
      tip: 'Compare all three sections. A full class has a waitlist, and a timetable clash blocks registration.',
      action: full ? 'Join waitlist' : 'Register section',
    },
    {
      label: 'Schedule',
      title: 'Review the spring timetable',
      description: waiting
        ? 'Amina is first on the waitlist. She can keep her place while you preview tuition, or take a seat when one opens.'
        : 'Amina is enrolled in both classes. Each class adds three credits to her course load.',
      tip: 'Only enrolled courses count toward the credit limit and tuition. Try Section B to see what happens when a seat opens.',
      action: 'Preview tuition',
    },
    {
      label: 'Tuition',
      title: 'Preview the term fees',
      description:
        'The bursar charges a fixed fee plus tuition for each enrolled credit. Choose a payment schedule for the sample term.',
      tip: 'Each installment gets a separate fee slip, called a challan. Changing the schedule keeps the total the same.',
      action: split ? 'Issue challans' : 'Issue challan',
    },
    {
      label: 'Statement',
      title: 'Student fee statement',
      description: 'Amina can see each challan and its due date in her student account.',
      tip: 'Go back to Course to compare the fees for an open section and a place on the waitlist.',
    },
  ];

  return (
    <Walkthrough
      vertical="university"
      steps={steps}
      step={step}
      onStep={(next) => {
        if (next === 0) setSeatOpened(false);
        setStep(next);
      }}
      blocked={
        step === 0 && conflict ? 'Section C overlaps with CS101. Choose Section A or B.' : undefined
      }
      summaryTitle="Spring term"
      summary={
        <SummaryRows
          rows={[
            ['Student', 'Amina Ali'],
            ['Program', 'BS Computer Science'],
            ['Enrolled credits', `${credits} of 18`],
            ...(step >= 2 ? [['Total due', pkr(total)] as [string, string]] : []),
          ]}
        />
      }
    >
      {step === 0 && (
        <div role="group" aria-label="CS102 sections" className="space-y-3">
          {sections.map((option) => (
            <Button
              key={option.label}
              size="touch"
              variant="outline"
              aria-pressed={option === section}
              className="h-auto w-full flex-wrap justify-start gap-2 border-input p-3 text-left whitespace-normal aria-pressed:border-accent-brand aria-pressed:bg-surface-sunken"
              onClick={() => setSection(option)}
            >
              <span className="mr-auto">
                <span className="flex items-center gap-2 text-base">
                  Section {option.label}
                  {option === section && <Check aria-hidden className="text-accent-brand" />}
                </span>
                <span className="block font-normal text-text-muted">{option.meeting}</span>
              </span>
              <StatusPill
                status={option.seats ? `${option.seats} seats` : 'Full'}
                tone={option.seats ? 'info' : 'warning'}
              />
            </Button>
          ))}
        </div>
      )}
      {step === 1 && (
        <>
          <SummaryRows
            rows={[
              ['CS101 · Programming', 'Monday · 9–10 am'],
              [`CS102 · Section ${section.label}`, section.meeting],
            ]}
          />
          <div
            className="mt-4 flex flex-wrap items-center justify-between gap-3"
            aria-live="polite"
          >
            <StatusPill
              status={waiting ? 'Waitlisted' : 'Enrolled'}
              tone={waiting ? 'warning' : 'success'}
            />
            {waiting && (
              <Button size="touch" variant="outline" onClick={() => setSeatOpened(true)}>
                Open a seat
              </Button>
            )}
          </div>
        </>
      )}
      {step === 2 && (
        <>
          <SummaryRows
            rows={[
              ['Fixed tuition', pkr(fixedTuition)],
              [`${credits} credits × ${pkr(creditRate)}`, pkr(credits * creditRate)],
            ]}
          />
          <div role="group" aria-label="Payment schedule" className="mt-5 flex flex-wrap gap-3">
            {[false, true].map((choice) => (
              <Button
                key={String(choice)}
                size="touch"
                variant="outline"
                className="flex-1 border-input aria-pressed:border-accent-brand aria-pressed:bg-surface-sunken"
                aria-pressed={choice === split}
                onClick={() => setSplit(choice)}
              >
                {choice === split && <Check aria-hidden />}
                {choice ? 'Two installments' : 'One payment'}
              </Button>
            ))}
          </div>
          <p className="mt-4 text-sm" aria-live="polite">
            {split ? `Two payments of ${pkr(total / 2)} each` : `One payment of ${pkr(total)}`}
          </p>
        </>
      )}
      {step === 3 && (
        <SummaryRows
          rows={[
            ['Challan 1042 · Due 15 Feb', pkr(split ? total / 2 : total)],
            ...(split ? [['Challan 1043 · Due 15 Mar', pkr(total / 2)] as [string, string]] : []),
          ]}
        />
      )}
    </Walkthrough>
  );
}
