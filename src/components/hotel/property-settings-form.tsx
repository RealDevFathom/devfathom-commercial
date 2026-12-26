'use client';

/**
 * PROP-01 — the property settings form.
 *
 * Built from the same primitives as the pharmacy settings surfaces
 * (`SectionCard`, `Input`, `Button`) and following the same three rules:
 *
 * - **No raw identifiers.** The mode is a named choice with a sentence of
 *   explanation, never a bare enum value (UX rule 1).
 * - **Errors land on fields.** The server publishes a rejection as
 *   `data.validation[field]`; every one of those names is a name in this form,
 *   so the message appears under the input and the input is marked
 *   `aria-invalid` (UX rule 11).
 * - **Nothing is a dead end.** The outstanding onboarding steps are listed with
 *   the reason each is outstanding, rather than one sentence saying "not ready"
 *   (UX rule 13).
 *
 * The mode is saved by its own mutation, because MODE-01 makes it a decision
 * about how the property operates rather than one field of a settings save.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { inferRouterOutputs } from '@trpc/server';
import { useSession } from 'next-auth/react';

import { Button, buttonVariants } from '@/components/ui/button';
import { PropertyStaffPanel } from './property-staff-panel';
import { publishedHotelTaxProfileSchema } from '@/lib/hotel/tax-profile';
import { hotelBusinessDatePolicy } from '@/lib/hotel/property';
import { SelectField } from '@/components/ui/select-field';
import { Input } from '@/components/ui/input';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { trpc } from '@/lib/trpc';
import type { AppRouter } from '@/server/routers/_app';

type PropertyView = inferRouterOutputs<AppRouter>['hotelProperty']['get'];

const labelClass =
  'block font-mono text-[0.6875rem] font-semibold uppercase tracking-wide text-text-muted';

function Field({
  children,
  error,
  hint,
  htmlFor,
  label,
}: {
  children: React.ReactNode;
  error?: string;
  hint?: string;
  htmlFor: string;
  label: string;
}) {
  return (
    <div className="min-w-0">
      <label className={labelClass} htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      {error ? (
        <p className="mt-1 text-sm text-destructive" id={`${htmlFor}-error`} role="alert">
          {error}
        </p>
      ) : hint ? (
        <p className="mt-1 text-xs text-text-muted" id={`${htmlFor}-hint`}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

function validationErrors(error: unknown): Record<string, string> {
  const validation = (error as { data?: { validation?: unknown } } | null)?.data?.validation;
  if (!validation || typeof validation !== 'object') return {};
  return Object.fromEntries(
    Object.entries(validation as Record<string, unknown>).map(([field, message]) => [
      field,
      Array.isArray(message) ? String(message[0]) : String(message),
    ])
  );
}

type PropertySelection = { branchId: string; organizationId: string; userId: string };

function ReloadPropertySettings() {
  return (
    <SectionCard title="Choose a property again" titleLevel={2}>
      <p className="text-sm text-text-muted">
        Your session or property access changed. Choose a property you can manage to continue.
      </p>
      <a
        href="/hotel/settings/property"
        className={buttonVariants({ variant: 'outline', className: 'mt-3 min-h-11' })}
      >
        Choose a property
      </a>
    </SectionCard>
  );
}

function matchesSelection(view: PropertyView, selection: PropertySelection) {
  return (
    view.property?.branchId === selection.branchId &&
    view.property.organizationId === selection.organizationId
  );
}

export function HotelPropertySettingsForm({
  initial,
  selection,
}: {
  initial: PropertyView;
  selection: PropertySelection;
}) {
  const { data: session } = useSession();
  if (
    session?.user.id !== selection.userId ||
    session.user.organizationId !== selection.organizationId ||
    !matchesSelection(initial, selection)
  ) {
    return <ReloadPropertySettings />;
  }
  return (
    <SelectedPropertySettings
      key={JSON.stringify([selection.organizationId, selection.userId, selection.branchId])}
      initial={initial}
      selection={selection}
    />
  );
}

function SelectedPropertySettings({
  initial,
  selection,
}: {
  initial: PropertyView;
  selection: PropertySelection;
}) {
  const { branchId } = selection;
  const [view, setView] = useState<PropertyView>(initial);
  // Values and revision advance together only after our save or explicit discard.
  // Mode/background refreshes must never rebase a still-visible facts draft.
  const [factsSnapshot, setFactsSnapshot] = useState(initial.property);
  const [factsVersion, setFactsVersion] = useState(0);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<string | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const mounted = useRef(false);
  const refreshGeneration = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      refreshGeneration.current += 1;
    };
  }, []);

  const accessDenied = (error: unknown) => {
    const code = (error as { data?: { code?: string } } | null)?.data?.code;
    return code === 'FORBIDDEN' || code === 'UNAUTHORIZED' || code === 'NOT_FOUND';
  };

  const utils = trpc.useUtils();
  const refresh = async (discardFacts = false) => {
    if (!mounted.current) return;
    const generation = ++refreshGeneration.current;
    setRefreshing(true);
    setRefreshFailed(false);
    try {
      const next = await utils.hotelProperty.get.fetch({ branchId }, { staleTime: 0 });
      if (!mounted.current || generation !== refreshGeneration.current) return;
      if (!matchesSelection(next, selection)) {
        setUnavailable(true);
        return;
      }
      setView(next);
      if (discardFacts) {
        setFactsSnapshot(next.property);
        setFactsVersion((version) => version + 1);
        setErrors({});
      }
    } catch (error) {
      if (!mounted.current || generation !== refreshGeneration.current) return;
      if (accessDenied(error)) setUnavailable(true);
      else setRefreshFailed(true);
      setSaved(null);
    } finally {
      if (mounted.current && generation === refreshGeneration.current) setRefreshing(false);
    }
  };

  const onError = (error: unknown, field: 'form' | 'mode') => {
    if (!mounted.current) return;
    if (accessDenied(error)) setUnavailable(true);
    if ((error as { data?: { code?: string } } | null)?.data?.code === 'CONFLICT') {
      setSaved(null);
      setErrors({
        [field]:
          'These settings changed elsewhere. Your edits are kept. Reload and review the latest values before saving again.',
      });
      return;
    }
    const fields = validationErrors(error);
    setSaved(null);
    setErrors(
      Object.keys(fields).length
        ? fields
        : { [field]: 'Could not save this change. Review your values and try again.' }
    );
  };

  const update = trpc.hotelProperty.update.useMutation({
    onSuccess: (result) => {
      if (!mounted.current) return;
      setErrors({});
      setSaved(result.activationSummary);
      void refresh(true);
    },
    onError: (error) => onError(error, 'form'),
  });

  const setMode = trpc.hotelProperty.modes.set.useMutation({
    onSuccess: (result, variables) => {
      if (!mounted.current) return;
      // Only advance across our own write. The subsequent refresh can include
      // someone else's edits, which the current draft has never displayed.
      setFactsSnapshot((draft) =>
        variables.expectedUpdatedAt instanceof Date &&
        draft.updatedAt.getTime() === variables.expectedUpdatedAt.getTime()
          ? { ...draft, updatedAt: result.updatedAt }
          : draft
      );
      setErrors({});
      setSaved(null);
      void refresh();
    },
    onError: (error) => onError(error, 'mode'),
  });

  const busy = update.isPending || setMode.isPending || refreshing;
  if (unavailable) return <ReloadPropertySettings />;
  const property = view.property;
  const tax = publishedHotelTaxProfileSchema.safeParse(factsSnapshot.taxConfiguration).data;
  const currentPolicy = hotelBusinessDatePolicy.safeParse(factsSnapshot.businessDatePolicy).data;
  if (!property || !factsSnapshot) {
    return <ReloadPropertySettings />;
  }

  const fieldProps = (name: string, hint = false) => ({
    'aria-invalid': Boolean(errors[name]),
    'aria-describedby': errors[name] ? `${name}-error` : hint ? `${name}-hint` : undefined,
  });

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? '').trim();
    const star = text('starCategory');
    const taxProfileId = text('taxProfileId');
    const rate = text('taxRate');
    const eventRate = text('eventTaxRate');
    const priceMode = text('priceMode');
    const province = text('province');
    const levyText = text('levies');
    const configure = Boolean(tax || eventRate || rate || priceMode || province || levyText);
    const levies = levyText
      ? levyText
          .split('\n')
          .filter((line) => line.trim())
          .map((line) => {
            const parts = /^(.*)\s+([0-9]+(?:\.[0-9]{1,2})?)$/.exec(line.trim());
            return { code: parts?.[1] ?? '', amountMinor: Math.round(Number(parts?.[2]) * 100) };
          })
      : [];
    const profile = publishedHotelTaxProfileSchema.safeParse({
      ...tax,
      productClass: 'HOTEL',
      priceMode,
      province,
      levies,
      eventServicesTaxBps: eventRate
        ? /^\d+(?:\.\d{1,2})?$/.test(eventRate)
          ? Math.round(Number(eventRate) * 100)
          : Number.NaN
        : null,
      roomServicesTaxBps: /^\d+(?:\.\d{1,2})?$/.test(rate) ? Math.round(Number(rate) * 100) : null,
    });
    if (configure && (!profile.success || !taxProfileId)) {
      const issues: Record<string, string> = {};
      if (!taxProfileId) issues.taxProfileId = 'Enter a name for the tax profile.';
      for (const issue of profile.error?.issues ?? []) {
        if (issue.path[0] === 'roomServicesTaxBps')
          issues.taxRate = 'Enter a rate from 0 to 100 with up to two decimal places.';
        else if (issue.path[0] === 'eventServicesTaxBps')
          issues.eventTaxRate = 'Enter a rate from 0 to 100 with up to two decimal places.';
        else if (issue.path[0] === 'levies')
          issues.levies =
            'Use one unique code and a nonnegative PKR amount per line, such as CITY 150.00.';
        else if (issue.path[0] === 'priceMode')
          issues.priceMode = 'Choose how tax applies to prices.';
        else issues.province = 'Choose the property’s province or territory.';
      }
      setSaved(null);
      setErrors(issues);
      return;
    }
    update.mutate({
      branchId,
      expectedUpdatedAt: factsSnapshot.updatedAt,
      name: text('name'),
      addressLine: text('addressLine'),
      city: text('city'),
      timezone: text('timezone'),
      starCategory: star ? Number(star) : null,
      checkInTime: text('checkInTime'),
      checkOutTime: text('checkOutTime'),
      auditTime: text('auditTime'),
      currency: text('currency'),
      taxProfileId: taxProfileId || null,
      ...(configure && profile.success ? { taxConfiguration: profile.data } : {}),
      ...(form.has('rollover') && !currentPolicy
        ? { businessDatePolicy: { rollover: 'audit' as const } }
        : {}),
      languages: text('languages')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean),
      bookingEngineSlug: text('bookingEngineSlug'),
    });
  };

  return (
    <div className="space-y-6">
      <SectionCard title={property.name} titleLevel={2}>
        <a
          href="/hotel/settings/property"
          className={buttonVariants({ variant: 'outline', className: 'min-h-11' })}
        >
          Change property
        </a>
        <Button
          variant="outline"
          className="ml-2 min-h-11"
          onClick={() => void refresh(true)}
          disabled={busy}
        >
          Reload and discard edits
        </Button>
        {refreshing ? (
          <p className="mt-3 text-sm text-text-muted" role="status">
            Refreshing property settings…
          </p>
        ) : refreshFailed ? (
          <div className="mt-3 space-y-2">
            <p className="text-sm text-destructive" role="alert">
              Could not refresh property settings. Retry to confirm the latest saved values.
            </p>
            <Button variant="outline" onClick={() => void refresh()} disabled={busy}>
              Refresh property settings
            </Button>
          </div>
        ) : null}
      </SectionCard>
      <SectionCard title="Setup steps" titleLevel={2}>
        <p className="text-sm text-text-body">{view.activationSummary}</p>
        <ul className="mt-3 space-y-2">
          {view.checklist.items.map((item) => (
            <li
              key={item.key}
              className="flex flex-wrap items-baseline gap-x-3 gap-y-1 border-l-2 border-border-strong pl-3"
            >
              <StatusPill status={item.state === 'DONE' ? 'Done' : 'Needs you'} />
              <span className="text-sm font-semibold text-text-strong">{item.label}</span>
              <span className="w-full text-xs text-text-muted">{item.why}</span>
              {item.blocksActivation && item.href && item.href !== '/hotel/settings/property' && (
                <a
                  className="inline-flex min-h-11 items-center text-sm underline focus-visible:ring-2 focus-visible:ring-ring"
                  href={
                    item.href.startsWith('/hotel/')
                      ? `${item.href}?branchId=${encodeURIComponent(branchId)}`
                      : item.href
                  }
                >
                  {item.linkLabel}
                </a>
              )}
            </li>
          ))}
        </ul>
      </SectionCard>

      <SectionCard title="How this property operates" titleLevel={2}>
        <fieldset className="space-y-2" disabled={busy}>
          <legend className="sr-only">Property mode</legend>
          {view.modeOptions.map((option) => (
            <label key={option.value} className="flex gap-3 text-sm text-text-body">
              <input
                type="radio"
                name="mode"
                value={option.value}
                checked={property.mode === option.value}
                onChange={() => {
                  if (!busy)
                    setMode.mutate({
                      branchId,
                      mode: option.value,
                      expectedUpdatedAt: property.updatedAt,
                    });
                }}
                className="mt-1"
              />
              <span>
                <span className="font-semibold text-text-strong">{option.label}</span>
                <span className="block text-xs text-text-muted">{option.description}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {errors.mode ? (
          <p className="mt-2 text-sm text-destructive" role="alert">
            {errors.mode}
          </p>
        ) : (
          <p className="mt-2 text-xs text-text-muted">
            The mode selects this property&rsquo;s defaults. Any mode can still enable any feature
            your package includes.
          </p>
        )}
      </SectionCard>

      <SectionCard title="Property facts" titleLevel={2}>
        <form key={factsVersion} onSubmit={onSubmit} aria-label="Property facts">
          <fieldset
            className="grid gap-4 sm:grid-cols-2 [&_input:not([type=checkbox])]:min-h-11"
            disabled={busy}
          >
            <legend className="sr-only">Property facts</legend>
            <Field htmlFor="name" label="Property name" error={errors.name}>
              <Input
                id="name"
                name="name"
                {...fieldProps('name')}
                defaultValue={factsSnapshot.name}
                required
              />
            </Field>
            <Field htmlFor="addressLine" label="Address" error={errors.addressLine}>
              <Input
                id="addressLine"
                name="addressLine"
                {...fieldProps('addressLine')}
                defaultValue={factsSnapshot.addressLine}
                required
              />
            </Field>
            <Field htmlFor="city" label="City" error={errors.city}>
              <Input
                id="city"
                name="city"
                {...fieldProps('city')}
                defaultValue={factsSnapshot.city}
                required
              />
            </Field>
            <Field
              htmlFor="timezone"
              label="Timezone"
              error={errors.timezone}
              hint="The zone this property dates its business days and audits in."
            >
              <Input
                id="timezone"
                name="timezone"
                {...fieldProps('timezone', true)}
                defaultValue={factsSnapshot.timezone}
                required
              />
            </Field>
            <Field
              htmlFor="starCategory"
              label="Star category"
              error={errors.starCategory}
              hint="Leave empty while the property is unrated."
            >
              <Input
                id="starCategory"
                name="starCategory"
                {...fieldProps('starCategory', true)}
                type="number"
                min={1}
                max={7}
                defaultValue={factsSnapshot.starCategory ?? ''}
              />
            </Field>
            <Field
              htmlFor="currency"
              label="Currency"
              error={errors.currency}
              hint="Three-letter code. Settlement is PKR."
            >
              <Input
                id="currency"
                name="currency"
                {...fieldProps('currency', true)}
                defaultValue={factsSnapshot.currency}
                required
              />
            </Field>
            <Field
              htmlFor="checkInTime"
              label="Check-in time"
              error={errors.checkInTime}
              hint="Use 24-hour time, e.g. 14:00."
            >
              <Input
                id="checkInTime"
                name="checkInTime"
                {...fieldProps('checkInTime', true)}
                defaultValue={factsSnapshot.checkInTime}
                required
              />
            </Field>
            <Field
              htmlFor="checkOutTime"
              label="Check-out time"
              error={errors.checkOutTime}
              hint="Use 24-hour time, e.g. 12:00."
            >
              <Input
                id="checkOutTime"
                name="checkOutTime"
                {...fieldProps('checkOutTime', true)}
                defaultValue={factsSnapshot.checkOutTime}
                required
              />
            </Field>
            <Field
              htmlFor="auditTime"
              label="Night audit time"
              error={errors.auditTime}
              hint="When the audit rolls the business date."
            >
              <Input
                id="auditTime"
                name="auditTime"
                {...fieldProps('auditTime', true)}
                defaultValue={factsSnapshot.auditTime}
                required
              />
            </Field>
            <div className="self-center">
              {currentPolicy ? (
                <p className="text-sm text-text-body">
                  The business date advances at night audit.
                  {property.businessDate
                    ? ` Open date: ${new Date(property.businessDate).toISOString().slice(0, 10)}.`
                    : ''}
                </p>
              ) : (
                <label className="flex min-h-11 items-center gap-3 text-sm">
                  <input
                    name="rollover"
                    type="checkbox"
                    aria-invalid={!!errors.businessDatePolicy}
                    aria-describedby={errors.businessDatePolicy ? 'rollover-error' : undefined}
                  />
                  Advance the business date when night audit closes.
                </label>
              )}
              {errors.businessDatePolicy && (
                <p id="rollover-error" role="alert" className="text-sm text-destructive">
                  {errors.businessDatePolicy}
                </p>
              )}
            </div>
            <Field
              htmlFor="languages"
              label="Languages"
              error={errors.languages}
              hint="Comma separated, e.g. en, ur."
            >
              <Input
                id="languages"
                name="languages"
                {...fieldProps('languages', true)}
                defaultValue={factsSnapshot.languages.join(', ')}
                required
              />
            </Field>
            <Field
              htmlFor="bookingEngineSlug"
              label="Booking page address"
              error={errors.bookingEngineSlug}
              hint="Lowercase letters, numbers and hyphens. Guests see this in the direct booking link."
            >
              <Input
                id="bookingEngineSlug"
                name="bookingEngineSlug"
                {...fieldProps('bookingEngineSlug', true)}
                defaultValue={factsSnapshot.bookingEngineSlug}
                required
              />
            </Field>
            <div className="space-y-2 border-t border-border-subtle pt-4 sm:col-span-2">
              <h3 className="font-semibold">Tax settings</h3>
              <p className="text-sm text-text-muted">
                Use your approved rates. Save the province, rate, price treatment and levies
                together before activation.
              </p>
            </div>
            <Field
              htmlFor="taxProfileId"
              label="Tax profile"
              error={errors.taxProfileId}
              hint="Name or reference of your tax profile."
            >
              <Input
                id="taxProfileId"
                name="taxProfileId"
                {...fieldProps('taxProfileId', true)}
                defaultValue={factsSnapshot.taxProfileId ?? ''}
                maxLength={191}
              />
            </Field>
            <Field htmlFor="province" label="Province or territory" error={errors.province}>
              <SelectField
                id="province"
                name="province"
                {...fieldProps('province')}
                defaultValue={tax?.province ?? ''}
              >
                <option value="">Choose a province or territory</option>
                <option value="PUNJAB">Punjab</option>
                <option value="SINDH">Sindh</option>
                <option value="KP">Khyber Pakhtunkhwa</option>
                <option value="BALOCHISTAN">Balochistan</option>
                <option value="ICT">Islamabad Capital Territory</option>
                <option value="GB">Gilgit-Baltistan</option>
                <option value="AJK">Azad Jammu and Kashmir</option>
              </SelectField>
            </Field>
            <Field
              htmlFor="taxRate"
              label="Services tax (%)"
              error={errors.taxRate}
              hint="Enter zero only if a zero rate applies."
            >
              <Input
                id="taxRate"
                name="taxRate"
                inputMode="decimal"
                {...fieldProps('taxRate', true)}
                defaultValue={tax ? tax.roomServicesTaxBps / 100 : ''}
              />
            </Field>
            <Field
              htmlFor="eventTaxRate"
              label="Event services tax (%)"
              hint="Required for banquet bookings. Leave blank if this property does not host events."
              error={errors.eventTaxRate}
            >
              <Input
                id="eventTaxRate"
                name="eventTaxRate"
                inputMode="decimal"
                {...fieldProps('eventTaxRate', true)}
                defaultValue={tax?.eventServicesTaxBps == null ? '' : tax.eventServicesTaxBps / 100}
              />
            </Field>
            <Field htmlFor="priceMode" label="Price treatment" error={errors.priceMode}>
              <SelectField
                id="priceMode"
                name="priceMode"
                {...fieldProps('priceMode')}
                defaultValue={tax?.priceMode ?? ''}
              >
                <option value="">Choose how tax applies</option>
                <option value="EXCLUSIVE">Add tax to prices</option>
                <option value="INCLUSIVE">Prices include tax</option>
              </SelectField>
            </Field>
            <div className="sm:col-span-2">
              <Field
                htmlFor="levies"
                label="Additional room levies (PKR)"
                hint="One code and amount per night on each line, such as CITY 150.00. Leave blank for no levies."
                error={errors.levies}
              >
                <textarea
                  id="levies"
                  name="levies"
                  className="mt-2 w-full rounded-control border border-input bg-surface-card p-3 text-sm focus-visible:ring-2 focus-visible:ring-ring"
                  rows={2}
                  {...fieldProps('levies', true)}
                  defaultValue={
                    tax?.levies
                      .map((entry) => `${entry.code} ${(entry.amountMinor / 100).toFixed(2)}`)
                      .join('\n') ?? ''
                  }
                />
              </Field>
              {errors.taxConfiguration && (
                <p className="mt-2 text-sm text-destructive" role="alert">
                  {errors.taxConfiguration}
                </p>
              )}
            </div>
            <div className="sm:col-span-2">
              {errors.form ? (
                <p className="mb-2 text-sm text-destructive" role="alert">
                  {errors.form}
                </p>
              ) : saved ? (
                <p className="mb-2 text-sm text-text-muted" role="status">
                  {saved}
                </p>
              ) : null}
              <Button type="submit" size="touch" disabled={busy}>
                {update.isPending ? 'Saving…' : 'Save property'}
              </Button>
            </div>
          </fieldset>
        </form>
      </SectionCard>
      {view.canManageAssignments && <PropertyStaffPanel {...selection} />}
    </div>
  );
}
