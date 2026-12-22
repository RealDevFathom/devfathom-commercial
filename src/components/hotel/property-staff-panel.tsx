'use client';

import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { SelectField } from '@/components/ui/select-field';
import { trpc } from '@/lib/trpc';

export function PropertyStaffPanel({
  branchId,
  organizationId,
  userId,
}: {
  branchId: string;
  organizationId: string;
  userId: string;
}) {
  const [chosen, setChosen] = useState('');
  const [confirmation, setConfirmation] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const roster = trpc.hotelProperty.access.roster.useQuery({ branchId }, { retry: false });
  const refresh = async () => {
    setConfirmation(false);
    setError('');
    const result = await roster.refetch();
    if (result.isSuccess) setMessage('Property access updated.');
  };
  const failure = () => {
    setConfirmation(false);
    setError('Access could not be updated. Refresh the list and check your permissions.');
    void roster.refetch();
  };
  const assign = trpc.hotelProperty.access.assign.useMutation({
    onSuccess: refresh,
    onError: failure,
  });
  const revoke = trpc.hotelProperty.access.revoke.useMutation({
    onSuccess: refresh,
    onError: failure,
  });
  const busy = assign.isPending || revoke.isPending || roster.isFetching;
  const { data } = roster;
  if (roster.isPending)
    return (
      <SectionCard title="Staff access">
        <p role="status">Loading staff and property roles…</p>
      </SectionCard>
    );
  if (
    roster.isError ||
    !data ||
    data.organizationId !== organizationId ||
    data.userId !== userId ||
    data.branchId !== branchId
  )
    return (
      <SectionCard title="Staff access">
        <p role="alert" className="text-sm text-text-muted">
          The staff list is unavailable. Only assigned workspace administrators can manage access.
        </p>
        <Button
          className="mt-3"
          size="touch"
          variant="outline"
          disabled={busy}
          onClick={() => void roster.refetch()}
        >
          Refresh staff list
        </Button>
      </SectionCard>
    );

  const member = data.members.find((item) => item.id === chosen);
  const roleName = (id: string) =>
    data.roles.find((role) => role.id === id)?.name ?? 'Unavailable role';
  const assigned = data.members.filter((person) => person.roleId);
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!member || busy || confirmation) return;
    const organizationRoleId = String(
      new FormData(event.currentTarget).get('organizationRoleId') ?? ''
    );
    if (!organizationRoleId) return;
    setMessage('');
    setError('');
    assign.mutate({ branchId, userId: member.id, organizationRoleId });
  }

  return (
    <SectionCard title="Staff access">
      <p className="text-sm text-text-muted">
        A property role limits what a member can do here within their workspace permissions. Another
        administrator must change your own access.
      </p>
      {assigned.length ? (
        <ul aria-label="Other staff with access" className="my-3 divide-y divide-border-subtle">
          {assigned.map((person) => (
            <li key={person.id} className="flex flex-wrap justify-between gap-2 py-3 text-sm">
              <span className="min-w-0 break-words">{person.name}</span>
              <span className="text-text-muted">{roleName(person.roleId!)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="my-3 text-sm">No other staff are assigned.</p>
      )}
      {data.members.length ? (
        <form
          aria-label="Manage property access"
          onSubmit={save}
          className="grid gap-4 sm:grid-cols-2"
        >
          <div className="min-w-0 space-y-2">
            <label className="block text-sm font-semibold" htmlFor="property-member">
              Team member
            </label>
            <SelectField
              id="property-member"
              required
              disabled={busy}
              value={member?.id ?? ''}
              onChange={(event) => {
                setChosen(event.target.value);
                setConfirmation(false);
                setError('');
                setMessage('');
              }}
            >
              <option value="" disabled>
                Select a member
              </option>
              {data.members.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name} · {person.email}
                </option>
              ))}
            </SelectField>
          </div>
          <div className="min-w-0 space-y-2">
            <label className="block text-sm font-semibold" htmlFor="property-role">
              Property role
            </label>
            <SelectField
              key={`${chosen}-${member?.roleId}`}
              id="property-role"
              name="organizationRoleId"
              required
              disabled={!member || busy || confirmation}
              defaultValue={member?.roleId ?? ''}
            >
              <option value="" disabled>
                Choose a role
              </option>
              {data.roles.map((role) => (
                <option key={role.id} value={role.id}>
                  {role.name}
                </option>
              ))}
            </SelectField>
          </div>
          <div className="flex flex-wrap gap-3 sm:col-span-2">
            {confirmation && member?.roleId ? (
              <>
                <p className="w-full text-sm">
                  Remove {member.name} from this property? They will lose access here. Their other
                  property assignments stay in place.
                </p>
                <Button
                  size="touch"
                  variant="destructive"
                  type="button"
                  disabled={busy}
                  onClick={() => revoke.mutate({ branchId, userId: member.id })}
                >
                  {revoke.isPending ? 'Removing…' : 'Confirm removal'}
                </Button>
                <Button
                  size="touch"
                  variant="outline"
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmation(false)}
                >
                  Cancel
                </Button>
              </>
            ) : (
              <>
                <Button size="touch" type="submit" disabled={busy || !member}>
                  {assign.isPending ? 'Saving…' : 'Save assignment'}
                </Button>
                {member?.roleId && (
                  <Button
                    size="touch"
                    type="button"
                    disabled={busy}
                    variant="destructive"
                    onClick={() => {
                      setConfirmation(true);
                      setMessage('');
                      setError('');
                    }}
                  >
                    Remove access
                  </Button>
                )}
              </>
            )}
          </div>
        </form>
      ) : (
        <p className="text-sm text-text-muted">
          Invite staff to the workspace first, then assign their property roles here.
        </p>
      )}
      {message && (
        <p role="status" className="mt-2 text-sm text-success">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
    </SectionCard>
  );
}
