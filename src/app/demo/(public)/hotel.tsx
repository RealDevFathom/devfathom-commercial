'use client';

import { useState } from 'react';
import { BedDouble, Check, Wrench } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { StatusPill } from '@/components/ui/status-pill';
import { ASSIGNABLE_ROOM_STATUSES, HOTEL_ROOM_STATUS_LABELS } from '@/lib/hotel/inventory';
import { SummaryRows, Walkthrough, type DemoStep } from './walkthrough';

const rooms = [
  { number: 201, type: 'Garden king', status: 'INSPECTED' },
  { number: 202, type: 'Courtyard twin', status: 'VACANT_DIRTY', repair: 'Shower valve replaced' },
  { number: 203, type: 'Courtyard twin', status: 'VACANT_CLEAN' },
  { number: 204, type: 'Garden king', status: 'VACANT_DIRTY', repair: 'Air conditioner repaired' },
] as const;

type RepairedRoom = Extract<(typeof rooms)[number], { repair: string }>;
const defaultReason = 'Changed linen and cleaned the bathroom';

export function HotelDemo() {
  const [step, setStep] = useState(0);
  const [room, setRoom] = useState<RepairedRoom>(rooms[3]);
  const [reason, setReason] = useState(defaultReason);
  const [passed, setPassed] = useState(true);

  // The maintenance block and the room's housekeeping status are separate records.
  const status = (
    [room.status, room.status, 'VACANT_CLEAN', passed ? 'INSPECTED' : 'VACANT_DIRTY'] as const
  )[step];
  const floor = rooms.map(
    (item) =>
      ({
        room: item,
        status: item === room ? status : item.status,
        blocked: 'repair' in item && (item !== room || step === 0),
      }) as const
  );
  const ready = floor.filter(
    (item) => !item.blocked && ASSIGNABLE_ROOM_STATUSES.includes(item.status)
  ).length;
  const invalid = step === 1 && !reason.trim();
  const steps: DemoStep[] = [
    {
      label: 'Rooms',
      title: 'Choose a repaired room',
      description: 'Maintenance has finished work in rooms 202 and 204 on the second floor.',
      tip: 'Select a room to see the repair note, then release its block so housekeeping can take over.',
      action: 'Release block',
    },
    {
      label: 'Cleaning',
      title: `Clean room ${room.number}`,
      description:
        'Releasing the block leaves the room vacant and dirty until housekeeping records the clean.',
      tip: 'Edit the sample reason or keep it as written. The next person can read it in the room history.',
      action: 'Mark clean',
    },
    {
      label: 'Inspection',
      title: `Inspect room ${room.number}`,
      description: 'Review the housekeeping note and decide whether the room passes inspection.',
      tip: 'Try returning the room for cleaning to see how a failed inspection affects availability.',
      action: 'Record inspection',
    },
    {
      label: 'Floor status',
      title: `Room ${room.number} ${passed ? 'passed inspection' : 'needs another clean'}`,
      description: `${ready} of ${floor.length} rooms on the second floor are ready for guests.`,
      tip: 'Go back to inspection and change the result to compare the two floor counts.',
    },
  ];

  return (
    <Walkthrough
      vertical="hotel"
      steps={steps}
      step={step}
      onStep={setStep}
      blocked={invalid ? 'Add a reason before marking the room clean.' : undefined}
      summaryTitle={`Room ${room.number}`}
      summary={
        <SummaryRows
          rows={[
            ['Room type', room.type],
            ['Repair', room.repair],
            ['Block', step === 0 ? 'Out of order' : 'Released'],
            [
              'Room status',
              <StatusPill
                key="status"
                status={HOTEL_ROOM_STATUS_LABELS[status]}
                tone={status === 'VACANT_DIRTY' ? 'warning' : 'success'}
              />,
            ],
            ['Ready on floor 2', `${ready} of ${floor.length}`],
          ]}
        />
      }
    >
      {(step === 0 || step === 3) && (
        <div className="grid gap-3 sm:grid-cols-2">
          {floor.map(({ room: item, status, blocked }) => {
            const selected = item === room;
            const Icon = blocked ? Wrench : BedDouble;
            const content = (
              <>
                <span className="flex w-full items-center gap-2 text-base font-semibold">
                  <Icon aria-hidden className="size-4" />
                  Room {item.number}
                  {step === 0 && selected && (
                    <Check aria-hidden className="ml-auto text-accent-brand" />
                  )}
                </span>
                <span className="text-sm font-normal text-text-muted">{item.type}</span>
                <StatusPill
                  status={blocked ? 'Out of order' : HOTEL_ROOM_STATUS_LABELS[status]}
                  tone={blocked ? 'danger' : status === 'VACANT_DIRTY' ? 'warning' : 'success'}
                />
              </>
            );
            return step === 0 && 'repair' in item ? (
              <Button
                key={item.number}
                size="touch"
                variant="outline"
                aria-pressed={selected}
                className="h-auto flex-col items-start border-input p-3 aria-pressed:border-accent-brand aria-pressed:bg-surface-sunken"
                onClick={() => {
                  if (selected) return;
                  setRoom(item);
                  setReason(defaultReason);
                  setPassed(true);
                }}
              >
                {content}
              </Button>
            ) : (
              <div
                key={item.number}
                className={`flex flex-col items-start gap-1.5 rounded-sm border bg-surface-page p-3 ${selected ? 'border-accent-brand' : 'border-border-subtle'}`}
              >
                {content}
              </div>
            );
          })}
        </div>
      )}
      {step === 1 && (
        <div className="space-y-4 text-sm">
          <p className="flex items-center gap-2 text-success">
            <Check aria-hidden className="size-4" /> {room.repair} · Block released
          </p>
          <label className="block font-semibold" htmlFor="cleaning-reason">
            Reason for status change
          </label>
          <Input
            id="cleaning-reason"
            className="h-11 rounded-control"
            value={reason}
            required
            maxLength={500}
            aria-invalid={invalid}
            aria-describedby={invalid ? 'cleaning-error' : undefined}
            onChange={(event) => setReason(event.target.value)}
          />
          {invalid && (
            <p id="cleaning-error" className="text-destructive">
              Describe what housekeeping cleaned.
            </p>
          )}
        </div>
      )}
      {step === 2 && (
        <div className="space-y-5 text-sm">
          <div className="border-s-2 border-border-strong ps-4">
            <p className="font-semibold">Housekeeping · Sana Ali</p>
            <p className="mt-1 wrap-anywhere text-text-body">{reason.trim()}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {[true, false].map((pass) => (
              <Button
                key={String(pass)}
                size="touch"
                variant="outline"
                className="border-input aria-pressed:border-accent-brand aria-pressed:bg-surface-sunken"
                aria-pressed={passed === pass}
                onClick={() => setPassed(pass)}
              >
                {passed === pass && <Check aria-hidden />}
                {pass ? 'Pass inspection' : 'Return for cleaning'}
              </Button>
            ))}
          </div>
        </div>
      )}
    </Walkthrough>
  );
}
