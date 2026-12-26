import { Fragment, useId, useState } from 'react';
import { format } from 'date-fns';
import { Input } from '@/components/ui/input';
import { TimePicker, formatTime12h } from '@/components/ui/time-picker';
import { isMeetingTimeRangeValid, MEETING_TIME_ORDER_ERROR } from '@/lib/meetings/time-range';

type Instants = { startTime: Date; endTime: Date };
type Fields = {
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  original?: Instants;
};

const empty: Fields = { startDate: '', startTime: '', endDate: '', endTime: '' };

// Shift the end by calendar days. Date-only ISO values use UTC, so a daylight
// saving change between the two dates cannot add or remove a day.
function moveEndDate({ startDate, endDate }: Fields, next: string) {
  if (!next || !endDate) return next;
  if (!startDate) return endDate;
  const shifted = new Date(Date.parse(endDate) + Date.parse(next) - Date.parse(startDate));
  return Number.isFinite(shifted.getTime()) ? shifted.toISOString().slice(0, 10) : next;
}

function localInstant(day: string, time: string, original?: Date) {
  // Editing the title alone must not round a stored instant to the minute or
  // change which occurrence of a repeated local hour it identifies.
  const local = `${day}T${time}`;
  if (original && format(original, "yyyy-MM-dd'T'HH:mm") === local) return original;
  return new Date(local);
}

export function useMeetingTimes() {
  const [value, setValue] = useState(empty);
  const { startDate, startTime, endDate, endTime, original } = value;
  const range =
    startDate && startTime && endDate && endTime
      ? {
          startTime: localInstant(startDate, startTime, original?.startTime),
          endTime: localInstant(endDate, endTime, original?.endTime),
        }
      : null;
  const invalid = range !== null && !isMeetingTimeRangeValid(range.startTime, range.endTime);

  function reset(times?: Instants) {
    setValue(
      times
        ? {
            startDate: format(times.startTime, 'yyyy-MM-dd'),
            startTime: format(times.startTime, 'HH:mm'),
            endDate: format(times.endTime, 'yyyy-MM-dd'),
            endTime: format(times.endTime, 'HH:mm'),
            original: times,
          }
        : empty
    );
  }

  return { fields: { value, onChange: setValue, invalid }, range: invalid ? null : range, reset };
}

export function MeetingTimeFields({
  value,
  onChange,
  invalid,
}: {
  value: Fields;
  onChange: (value: Fields) => void;
  invalid: boolean;
}) {
  const id = useId();
  const errorId = invalid ? id + '-error' : undefined;
  const timeClass =
    'min-h-11 min-w-0 rounded-md border border-input bg-background px-2.5 py-1 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-invalid:border-destructive';
  return (
    <div
      role="group"
      aria-label="Meeting times"
      aria-describedby={errorId}
      className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
    >
      {(['start', 'end'] as const).map((side) => {
        const end = side === 'end';
        const name = end ? 'End' : 'Start';
        const timeValue = end ? value.endTime : value.startTime;
        const inputId = id + '-' + side;
        return (
          <Fragment key={side}>
            <label className="min-w-0 space-y-1 text-xs font-medium text-foreground">
              {name} date
              <Input
                type="date"
                className="min-h-11"
                required
                value={end ? value.endDate : value.startDate}
                min={end && value.startDate ? value.startDate : undefined}
                aria-invalid={(end && invalid) || undefined}
                aria-describedby={end ? errorId : undefined}
                onChange={(event) => {
                  const day = event.target.value;
                  onChange(
                    end
                      ? { ...value, endDate: day }
                      : {
                          ...value,
                          startDate: day,
                          endDate: moveEndDate(value, day),
                        }
                  );
                }}
              />
            </label>
            <div className="min-w-0 space-y-1">
              <label htmlFor={inputId} className="block text-xs font-medium text-foreground">
                {name} time
              </label>
              <TimePicker
                id={inputId}
                aria-label={`${name} time, ${formatTime12h(timeValue) ?? 'Select time'}`}
                value={timeValue}
                onChange={(time) =>
                  onChange(end ? { ...value, endTime: time } : { ...value, startTime: time })
                }
                invalid={end && invalid}
                aria-describedby={end ? errorId : undefined}
                className={timeClass}
              />
            </div>
          </Fragment>
        );
      })}
      {invalid && (
        <p id={errorId} role="alert" className="col-span-full text-sm text-destructive">
          {MEETING_TIME_ORDER_ERROR}
        </p>
      )}
    </div>
  );
}
