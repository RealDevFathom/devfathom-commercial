'use client';

import { useState } from 'react';
import { trpc } from '@/lib/trpc';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { HOTEL_ROOM_STATUS_LABELS } from '@/lib/hotel/inventory';
import { Choice, Field, Outcome, fields, line } from './operation-fields';
import { StayLoading, StayFailure, stayQuery } from './stay-display';
import type { HotelSelection } from './operation-page';

const taskLabels = {
  OPEN: 'Open',
  IN_PROGRESS: 'In progress',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  RESOLVED: 'Resolved',
};
const actions = {
  VACANT_CLEAN: 'Mark clean',
  VACANT_DIRTY: 'Return to cleaning',
  INSPECTED: 'Pass inspection',
};
export function Housekeeping({ branchId }: HotelSelection) {
  const [filter, setFilter] = useState('');
  const api = trpc.hotelHousekeeping;
  const board = api.list.useQuery({ branchId }, { ...stayQuery, refetchInterval: 30000 });
  const team = api.team.useQuery({ branchId }, stayQuery);
  const refresh = () => {
    void board.refetch();
  };
  const create = api.createTask.useMutation({ onSuccess: refresh });
  const update = api.updateTask.useMutation({ onSuccess: refresh });
  const status = api.setStatus.useMutation({ onSuccess: refresh });
  if (board.error) return <StayFailure error={board.error} retry={refresh} />;
  if (!board.data) return <StayLoading label="Room board" />;
  const { rooms, tasks } = board.data;
  if (!rooms.length)
    return (
      <SectionCard title="No rooms yet">
        Ask your property administrator to commission rooms.
      </SectionCard>
    );
  const visible = [...rooms.map((r) => ({ ...r, bedId: undefined })), ...board.data.beds].filter(
    (r) => !filter || r.status === filter
  );
  return (
    <div className="space-y-5">
      <SectionCard title="Assign a task">
        <form
          className={fields}
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            create.mutate({
              branchId,
              title: String(form.get('title')),
              roomId: String(form.get('room')),
              assignedToId: String(form.get('person') || '') || undefined,
            });
          }}
        >
          <Choice label="Room" name="room">
            {rooms.map((r) => (
              <option key={r.roomId} value={r.roomId}>
                {r.number}
              </option>
            ))}
          </Choice>
          <Field label="Task" placeholder="Replace towels" name="title" maxLength={160} />
          <Choice label="Assigned to" name="person" required={false}>
            <option value="">Unassigned</option>
            {team.data?.map(({ user }) => (
              <option key={user.id} value={user.id}>
                {user.name}
              </option>
            ))}
          </Choice>
          <Button size="touch" type="submit" disabled={create.isPending}>
            Add task
          </Button>
        </form>
        <Outcome mutation={create} message="Task added." />
        {team.error && <StayFailure error={team.error} retry={() => void team.refetch()} />}
      </SectionCard>
      <SectionCard title="Cleaning queue">
        {!tasks.length && <p>New and checkout tasks will appear here.</p>}
        {tasks.map((t) => (
          <div key={t.id} className={line}>
            <div className="min-w-0 break-words">
              <strong>
                Room {rooms.find((r) => r.roomId === t.roomId)?.number} · {t.title}
              </strong>
              <p>
                {team.data?.find((r) => r.user.id === t.assignedToId)?.user.name ?? 'Unassigned'}
              </p>
            </div>
            <StatusPill status={taskLabels[t.status]} />
            {(t.status === 'OPEN' || t.status === 'IN_PROGRESS') && (
              <Button
                size="touch"
                variant="outline"
                disabled={update.isPending}
                onClick={() =>
                  update.mutate({
                    branchId,
                    taskId: t.id,
                    status: t.status === 'OPEN' ? 'IN_PROGRESS' : 'COMPLETED',
                  })
                }
              >
                {t.status === 'OPEN' ? 'Start task' : 'Complete task'}
              </Button>
            )}
          </div>
        ))}
        <Outcome mutation={update} />
      </SectionCard>
      <SectionCard
        title="Room status"
        actions={
          <Choice
            label="Show"
            required={false}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          >
            <option value="">All rooms</option>
            {Object.entries(HOTEL_ROOM_STATUS_LABELS).map(([k, v]) => (
              <option value={k} key={k}>
                {v}
              </option>
            ))}
          </Choice>
        }
      >
        {!visible.length && <p>No rooms match this filter.</p>}
        {visible.map((r) => (
          <div className={line} key={r.bedId ?? r.roomId}>
            <strong>Room {r.number}</strong>
            <StatusPill status={HOTEL_ROOM_STATUS_LABELS[r.status]} />
            <div className="flex flex-wrap gap-2">
              {(['VACANT_DIRTY', 'VACANT_CLEAN', 'INSPECTED'] as const)
                .filter((s) =>
                  r.status === 'VACANT_DIRTY'
                    ? s === 'VACANT_CLEAN'
                    : r.status === 'VACANT_CLEAN'
                      ? s !== 'VACANT_CLEAN'
                      : r.status === 'INSPECTED' && s === 'VACANT_DIRTY'
                )
                .map((s) => (
                  <Button
                    key={s}
                    size="touch"
                    variant="outline"
                    disabled={status.isPending}
                    onClick={() =>
                      status.mutate({
                        branchId,
                        roomId: r.roomId,
                        bedId: r.bedId,
                        status: s,
                        expectedStatus: r.status,
                        reason: actions[s],
                      })
                    }
                  >
                    {actions[s]}
                  </Button>
                ))}
            </div>
          </div>
        ))}
        <Outcome mutation={status} />
      </SectionCard>
    </div>
  );
}

export function Maintenance({ branchId }: HotelSelection) {
  const api = trpc.hotelMaintenance;
  const board = api.list.useQuery({ branchId }, stayQuery);
  const refresh = () => {
    void board.refetch();
  };
  const create = api.create.useMutation({ onSuccess: refresh });
  const progress = api.progress.useMutation({ onSuccess: refresh });
  if (board.error) return <StayFailure error={board.error} retry={refresh} />;
  if (!board.data) return <StayLoading label="Service orders" />;
  const { orders, staff, rooms, manager } = board.data;
  return (
    <div className="space-y-5">
      {manager && (
        <SectionCard title="New service order">
          <form
            className={fields}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              create.mutate({
                branchId,
                title: String(f.get('title')),
                category: f.get('category') === 'REPAIR' ? 'REPAIR' : 'LOST_FOUND',
                assignedToId: String(f.get('person') || '') || undefined,
                roomId: String(f.get('room') || '') || undefined,
              });
            }}
          >
            <Choice label="Type" name="category">
              <option value="REPAIR">Repair</option>
              <option value="LOST_FOUND">Lost and found</option>
            </Choice>
            <Choice label="Location" name="room" required={false}>
              <option value="">Common area</option>
              {rooms.map((r) => (
                <option key={r.id} value={r.id}>
                  Room {r.number}
                </option>
              ))}
            </Choice>
            <Field label="Description" name="title" maxLength={160} />
            <Choice label="Assign to" name="person" required={false}>
              <option value="">Myself</option>
              {staff.map(({ user }) => (
                <option key={user.id} value={user.id}>
                  {user.name}
                </option>
              ))}
            </Choice>
            <Button type="submit" size="touch" disabled={create.isPending}>
              Create order
            </Button>
          </form>
          <Outcome mutation={create} message="Order created." />
        </SectionCard>
      )}
      <SectionCard title={manager ? 'Service orders' : 'Assigned to you'}>
        {!orders.length && <p>There are no service orders to show.</p>}
        {orders.map((o) => (
          <div key={o.id} className={line}>
            <div className="min-w-0 break-words">
              <p className="text-text-muted">
                {o.category === 'REPAIR' ? 'Repair' : 'Lost and found'} ·{' '}
                {rooms.find((r) => r.id === o.roomId)?.number ?? 'Common area'} ·{' '}
                {staff.find((p) => p.user.id === o.assignedToId)?.user.name ?? 'Myself'}
              </p>
              <strong>{o.title}</strong>
              <p>{o.resolution}</p>
            </div>
            <StatusPill status={taskLabels[o.status as keyof typeof taskLabels]} />
            {o.status !== 'RESOLVED' && (
              <form
                className="flex flex-wrap items-end gap-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  progress.mutate({
                    branchId,
                    id: o.id,
                    resolution:
                      String(new FormData(e.currentTarget).get('resolution') || '') || undefined,
                  });
                }}
              >
                {o.status === 'IN_PROGRESS' && (
                  <Field label="Resolution" name="resolution" minLength={3} maxLength={500} />
                )}
                <Button variant="outline" size="touch" type="submit" disabled={progress.isPending}>
                  {o.status === 'OPEN' ? 'Start work' : 'Resolve'}
                </Button>
              </form>
            )}
          </div>
        ))}
        <Outcome mutation={progress} />
      </SectionCard>
    </div>
  );
}
