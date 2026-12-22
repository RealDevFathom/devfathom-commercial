'use client';
import Link from 'next/link';
import { SectionCard } from '@/components/ui/section-card';
import { Button } from '@/components/ui/button';
import { trpc } from '@/lib/trpc';
import type { HotelSelection } from './operation-page';
import {
  amount,
  Choice,
  Field,
  fields,
  line,
  money,
  moneyInput,
  Outcome,
} from './operation-fields';
import { StayLoading, StayFailure, stayQuery } from './stay-display';

const cycles = { SLOT: 'Day use', NIGHTLY: 'Nightly', WEEKLY: 'Weekly', MONTHLY: 'Monthly' };
export function Rates({ branchId }: HotelSelection) {
  const plans = trpc.hotelRates.ratePlans;
  const query = plans.workspace.useQuery({ branchId }, stayQuery);
  const refresh = () => {
    void query.refetch();
  };
  const create = plans.create.useMutation({ onSuccess: refresh });
  const publish = plans.publishPrice.useMutation({ onSuccess: refresh });
  if (query.error) return <StayFailure error={query.error} retry={refresh} />;
  const data = query.data;
  if (!data) return <StayLoading label="Rate plans" />;
  if (data.tax === null || !data.roomTypes.length)
    return (
      <SectionCard title="Finish setup before pricing">
        <Link
          className="underline"
          href={
            '/hotel/settings/' +
            (data.tax === null ? 'property' : 'rooms') +
            '?branchId=' +
            encodeURIComponent(branchId)
          }
        >
          {data.tax === null ? 'Set the property tax profile' : 'Create a room type'}
        </Link>
      </SectionCard>
    );
  return (
    <div className="space-y-5">
      <SectionCard
        title="New rate plan"
        eyebrow={
          data.currency +
          ' · ' +
          data.tax / 100 +
          '% tax ' +
          (data.priceMode === 'INCLUSIVE' ? 'included' : 'added')
        }
      >
        <form
          className={fields}
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const cycle = data.cycles.find((c) => c === f.get('cycle'));
            if (!cycle || data.tax === null) return;
            create.mutate({
              branchId,
              roomTypeId: String(f.get('room')),
              code: String(f.get('code')),
              name: String(f.get('name')),
              taxBasisPoints: data.tax,
              billingCycle: cycle,
              mealPlanId: String(f.get('meal')) || undefined,
              minimumNights: Number(f.get('minimum')),
              extraAdultMinor: amount(f, 'extra'),
            });
          }}
        >
          <Choice label="Room type" name="room">
            {data.roomTypes.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} · {r.baseAdults} included
              </option>
            ))}
          </Choice>
          <Field label="Code" name="code" maxLength={40} placeholder="STANDARD" />
          <Field label="Plan name" name="name" maxLength={160} />
          <Choice label="Billing cycle" name="cycle">
            {data.cycles.map((c) => (
              <option key={c} value={c}>
                {cycles[c]}
              </option>
            ))}
          </Choice>
          <Choice label="Meal plan" name="meal" required={false}>
            <option value="">No meals</option>
            {data.meals.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </Choice>
          <Field
            label="Minimum nights or slots"
            name="minimum"
            type="number"
            min={1}
            defaultValue="1"
          />
          <Field
            label={'Additional adult per period (' + data.currency + ')'}
            name="extra"
            defaultValue="0"
            {...moneyInput}
          />
          <Button type="submit" size="touch" disabled={create.isPending}>
            Create plan
          </Button>
        </form>
        <Outcome mutation={create} message="Plan created. Publish a price to make it bookable." />
      </SectionCard>
      {data.plans.length > 0 && (
        <SectionCard title="Publish a price">
          <p className="mb-4 text-sm text-text-muted">
            Both dates are included. The latest price covers overlapping dates. Weekly and monthly
            prices are prorated by calendar day.
          </p>
          <form
            className={fields}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const plan = data.plans.find((p) => p.id === f.get('plan'));
              if (!plan) return;
              publish.mutate({
                branchId,
                ratePlanId: plan.id,
                roomTypeId: plan.roomTypeId,
                validFrom: String(f.get('from')),
                validTo: String(f.get('to')),
                netMinor: BigInt(amount(f)),
              });
            }}
          >
            <Choice label="Rate plan" name="plan">
              {data.plans.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.code} · {p.name}
                </option>
              ))}
            </Choice>
            <Field
              label={'Price per period (' + data.currency + ')'}
              name="amount"
              {...moneyInput}
            />
            <Field label="From" name="from" type="date" />
            <Field label="Through" name="to" type="date" />
            <Button type="submit" disabled={publish.isPending} size="touch">
              Publish price
            </Button>
          </form>
          <Outcome mutation={publish} message="Price published." />
        </SectionCard>
      )}
      <SectionCard title="Current plans">
        {!data.plans.length && <p>Create a rate plan for your first room type.</p>}
        {data.plans.map((p) => (
          <div className={line} key={p.id}>
            <div>
              <strong>
                {p.code} · {p.name}
              </strong>
              <p className="text-text-muted">
                {data.roomTypes.find((t) => t.id === p.roomTypeId)?.name} ·{' '}
                {cycles[p.billingCycle as keyof typeof cycles]}
              </p>
            </div>
            <div className="tabular-nums">
              {p.prices.length
                ? p.prices.map((r) => (
                    <p key={r.id}>
                      {r.validFrom.toISOString().slice(0, 10)} –{' '}
                      {r.validTo.toISOString().slice(0, 10)} · {money(r.netMinor, p.currency)}
                    </p>
                  ))
                : 'Awaiting price'}
            </div>
          </div>
        ))}
      </SectionCard>
    </div>
  );
}
