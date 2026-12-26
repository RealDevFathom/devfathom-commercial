'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Button, buttonVariants } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import {
  HOTEL_JOURNEY_CHANNEL_LABELS as channels,
  HOTEL_JOURNEY_LANGUAGE_LABELS as languages,
  HOTEL_JOURNEY_MOMENT_LABELS as moments,
  type HotelJourneyChannelValue,
  type HotelJourneyLanguageValue,
  type HotelJourneyConsentPurpose,
} from '@/lib/hotel/journey-templates';
import { trpc } from '@/lib/trpc';
import { Choice, Field, Outcome, fields, line, money } from './operation-fields';
import type { HotelSelection } from './operation-page';
import { StayFailure, StayLoading, stayQuery } from './stay-display';

const clock = (v: number) =>
  [Math.floor(v / 60), v % 60].map((n) => String(n).padStart(2, '0')).join(':');
const dateTime = (date: Date, zone: string) =>
  new Date(date).toLocaleString('en-GB', {
    timeZone: zone,
    dateStyle: 'medium',
    timeStyle: 'short',
  });
const purposeName = { SERVICE: 'Service', MARKETING: 'Marketing' };

function TemplatesLink({ branchId }: { branchId: string }) {
  return (
    <Link
      className={buttonVariants({ size: 'touch', variant: 'outline' })}
      href={'/hotel/settings/journey?branchId=' + encodeURIComponent(branchId)}
    >
      Review templates
    </Link>
  );
}
export function GuestJourney({ branchId, reservationId, support }: HotelSelection) {
  const [search, setSearch] = useState('');
  const [chosen, choose] = useState(reservationId ?? '');
  const list = trpc.hotelJourneys.stays.useQuery({ branchId, search }, stayQuery);
  const selected = chosen || list.data?.[0]?.id;
  return (
    <div className="space-y-5">
      <SectionCard title="Find a stay">
        <form
          className={fields}
          onSubmit={(e) => {
            e.preventDefault();
            setSearch(String(new FormData(e.currentTarget).get('search') ?? '').trim());
            choose('');
          }}
        >
          <Field
            label="Guest name or confirmation"
            name="search"
            required={false}
            maxLength={120}
          />
          <Button variant="outline" type="submit" size="touch" disabled={list.isFetching}>
            Search
          </Button>
          {list.data?.length ? (
            <Choice
              label="Reservation"
              value={selected ?? ''}
              onChange={(e) => choose(e.target.value)}
            >
              {list.data.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.confirmationNumber} · {row.primaryGuest.firstName}{' '}
                  {row.primaryGuest.lastName}
                </option>
              ))}
              {chosen && !list.data.some((row) => row.id === chosen) && (
                <option value={chosen}>Selected reservation</option>
              )}
            </Choice>
          ) : null}
        </form>
        {list.isPending ? (
          <StayLoading label="Loading stays…" />
        ) : list.error ? (
          <StayFailure error={list.error} retry={() => void list.refetch()} />
        ) : !list.data.length ? (
          <p className="mt-3 text-sm">No matching stays. Try a different name or confirmation.</p>
        ) : null}
      </SectionCard>
      {selected && (
        <JourneyDetail
          key={selected}
          branchId={branchId}
          reservationId={selected}
          support={support}
        />
      )}
    </div>
  );
}

function JourneyDetail({
  branchId,
  reservationId,
  support,
}: {
  branchId: string;
  reservationId: string;
  support: boolean;
}) {
  const input = { branchId, reservationId };
  const api = trpc.hotelJourneys;
  const query = api.detail.useQuery(input, stayQuery);
  const [channel, setChannel] = useState<HotelJourneyChannelValue>('WHATSAPP');
  const [purpose, setPurpose] = useState<HotelJourneyConsentPurpose>('SERVICE');
  const [confirmation, setConfirmation] = useState('');
  const refresh = async () => {
    setConfirmation('');
    await query.refetch();
  };
  const consent = api.consent.useMutation({ onSuccess: refresh });
  const offer = api.offer.useMutation({ onSuccess: refresh });
  const decide = api.decide.useMutation({
    onSuccess: async () => {
      offer.reset();
      await refresh();
    },
  });
  const run = api.run.useMutation({ onSuccess: refresh });
  const disabled =
    support ||
    query.isFetching ||
    consent.isPending ||
    offer.isPending ||
    decide.isPending ||
    run.isPending;
  if (query.isPending) return <StayLoading label="Loading guest preferences…" />;
  if (query.error) return <StayFailure error={query.error} retry={() => void query.refetch()} />;
  const { consents, canOffer, extras, offers, outbox, quiet, approved, finance, timezone } =
    query.data;
  const prepared = offers.find((item) => item.id === offer.data?.id);
  const current = consents.find((c) => c.channel === channel && c.purpose === purpose);
  return (
    <>
      {support && (
        <p role="status">Guest preferences and offers are read-only in a support session.</p>
      )}
      <SectionCard title="Guest consent">
        <p className="text-sm text-text-muted">
          Record the guest’s decision separately for each purpose and channel. It applies to all of
          this guest’s stays here.
        </p>
        {consents.map((c) => (
          <div className={line} key={c.channel + c.purpose}>
            <span>
              {channels[c.channel]} · {purposeName[c.purpose]} · {languages[c.language]}
            </span>
            <StatusPill status={c.granted ? 'Granted' : 'Withdrawn'} />
          </div>
        ))}
        <form
          className="mt-4"
          onSubmit={(e) => {
            e.preventDefault();
            const form = new FormData(e.currentTarget);
            consent.mutate({
              ...input,
              purpose,
              channel,
              language: String(form.get('language')) as HotelJourneyLanguageValue,
              expectedVersion: current?.version ?? 0,
              granted: form.get('decision') === 'grant',
              evidence: String(form.get('evidence')),
            });
          }}
        >
          <fieldset className={fields} disabled={disabled}>
            <Choice
              label="Purpose"
              value={purpose}
              onChange={(e) => {
                consent.reset();
                setPurpose(e.target.value as HotelJourneyConsentPurpose);
              }}
            >
              {Object.entries(purposeName).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </Choice>
            <Choice
              label="Channel"
              value={channel}
              onChange={(e) => {
                consent.reset();
                setChannel(e.target.value as HotelJourneyChannelValue);
              }}
            >
              {Object.entries(channels).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </Choice>
            <Choice
              key={channel + purpose + current?.language}
              label="Language"
              name="language"
              defaultValue={current?.language ?? 'EN'}
            >
              {Object.entries(languages).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </Choice>
            <Choice
              key={'decision' + channel + purpose + current?.version}
              label="Guest decision"
              name="decision"
              defaultValue=""
            >
              <option value="" disabled>
                Choose a decision
              </option>
              <option value="grant">Granted permission</option>
              <option value="withdraw">Withdrew permission</option>
            </Choice>
            <Field
              key={'evidence' + channel + purpose + current?.version}
              name="evidence"
              label="Source of consent"
              placeholder="Signed form at reception"
              maxLength={250}
              minLength={3}
            />
            <Button size="touch" type="submit" disabled={disabled}>
              Record decision
            </Button>
          </fieldset>
        </form>
        <Outcome mutation={consent} message="Guest preferences updated." />
        {consent.error && (
          <Button size="touch" variant="outline" onClick={() => void refresh()}>
            Refresh preferences
          </Button>
        )}
      </SectionCard>
      <SectionCard title="Pre-arrival offers">
        {canOffer ? (
          <p className="text-sm text-text-muted">
            Each offer holds its tax-inclusive price for 24 hours or until check-in. Accepting it
            posts one charge to the folio.
          </p>
        ) : (
          <p className="text-sm text-text-muted">New offers require an upcoming confirmed stay.</p>
        )}
        {canOffer && extras.length > 0 && (
          <form
            className="mt-4 grid min-w-0 items-end gap-3 sm:grid-cols-[minmax(0,1fr)_auto]"
            onSubmit={(e) => {
              e.preventDefault();
              offer.mutate({
                ...input,
                extraId: String(new FormData(e.currentTarget).get('extra')),
              });
            }}
          >
            <Choice
              key={offers.length}
              name="extra"
              label="Add-on"
              wrapLabels
              defaultValue=""
              disabled={disabled}
              onChange={() => {
                offer.reset();
                decide.reset();
              }}
            >
              <option value="" disabled>
                Choose an add-on
              </option>
              {extras.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name} · {money(e.amount, e.currency)}
                </option>
              ))}
            </Choice>
            <Button type="submit" size="touch" disabled={disabled}>
              Prepare offer
            </Button>
          </form>
        )}
        {canOffer && !extras.length && (
          <p className="mt-2 text-sm">
            {offers.length
              ? 'No further add-ons are available for this stay. Each add-on can be offered once.'
              : 'Choose an active one-off charge with a tax rate and enable pre-arrival offers in the extras catalog.'}
          </p>
        )}
        <Outcome
          mutation={offer}
          message={
            prepared?.status === 'Open'
              ? 'Offer available below.'
              : prepared
                ? `This offer is already ${prepared.status.toLowerCase()}.`
                : 'Review the current offers for this stay.'
          }
        />
        {offers.map((item) => (
          <div className={line} key={item.id}>
            <div>
              <strong>
                {item.name} · {money(item.amount, item.currency)}
              </strong>
              <p className="text-text-muted">
                Expires {dateTime(item.expiresAt, timezone)} · {timezone}
              </p>
            </div>
            <StatusPill status={item.status} />
            {item.status === 'Open' && canOffer && (
              <div className="flex flex-wrap gap-2">
                {confirmation === item.id ? (
                  <>
                    <Button
                      size="touch"
                      disabled={disabled}
                      onClick={() => decide.mutate({ ...input, offerId: item.id, accept: true })}
                    >
                      Post {money(item.amount, item.currency)}
                    </Button>
                    <Button size="touch" variant="outline" onClick={() => setConfirmation('')}>
                      Cancel
                    </Button>
                  </>
                ) : (
                  <>
                    {finance && (
                      <Button
                        size="touch"
                        disabled={disabled}
                        onClick={() => setConfirmation(item.id)}
                      >
                        Guest accepted
                      </Button>
                    )}
                    <Button
                      size="touch"
                      variant="outline"
                      disabled={disabled}
                      onClick={() => decide.mutate({ ...input, offerId: item.id, accept: false })}
                    >
                      Guest declined
                    </Button>
                  </>
                )}
              </div>
            )}
          </div>
        ))}
        <Outcome mutation={decide} message="Offer decision recorded." />
      </SectionCard>
      <SectionCard title="Sandbox outbox">
        <p className="text-sm text-text-muted">
          Run the journey to render due messages using approved templates and current consent.
          Nothing leaves the sandbox. Private links and access details are placeholders.
        </p>
        <p className="mt-2 text-sm">
          {approved} approved templates.{' '}
          {quiet
            ? 'Promotional messages wait during quiet hours, ' +
              clock(quiet.startMinute) +
              '–' +
              clock(quiet.endMinute) +
              ' ' +
              timezone +
              '.'
            : 'Promotional quiet hours are disabled.'}
        </p>
        {!finance && (
          <p className="mt-2 text-sm">Messages with financial details require folio access.</p>
        )}
        <div className="my-4 flex flex-wrap gap-3">
          <Button size="touch" disabled={disabled || !approved} onClick={() => run.mutate(input)}>
            {run.isPending ? 'Running…' : 'Run journey'}
          </Button>
          <TemplatesLink branchId={branchId} />
        </div>
        <Outcome
          mutation={run}
          message={
            run.data
              ? run.data.rendered +
                ' rendered, ' +
                run.data.deferred +
                ' deferred, ' +
                run.data.alreadySent +
                ' already in the outbox.'
              : ''
          }
        />
        {!outbox.length && (
          <p className="text-sm text-text-muted">No messages for this stay yet.</p>
        )}
        {outbox.map((item) => (
          <article key={item.id} className="space-y-2 border-t border-border-subtle py-4 text-sm">
            <h3 className="font-semibold">
              {moments[item.template.moment]} · {channels[item.template.channel]} ·{' '}
              {languages[item.template.language]}
            </h3>
            <p className="text-text-muted">
              {dateTime(item.createdAt, timezone)} · {timezone} · Version {item.template.version}
            </p>
            <div
              dir={item.template.language === 'UR' ? 'rtl' : 'ltr'}
              lang={item.template.language.toLowerCase()}
              className="whitespace-pre-wrap break-words leading-7"
            >
              {item.subject && <strong>{item.subject}</strong>}
              <p>{item.body}</p>
            </div>
          </article>
        ))}
      </SectionCard>
    </>
  );
}

export function GuestCampaigns({ branchId, support }: HotelSelection) {
  const api = trpc.hotelMarketing;
  const [templateId, setTemplate] = useState('');
  const templates = api.templates.useQuery({ branchId }, stayQuery);
  const template = templates.data?.find((t) => t.id === templateId);
  const preview = api.preview.useQuery(
    { branchId, templateId },
    { ...stayQuery, enabled: !!template }
  );
  const launch = api.launch.useMutation({
    onSuccess: async () => {
      await preview.refetch();
    },
  });
  if (templates.isPending) return <StayLoading label="Loading approved messages…" />;
  if (templates.error)
    return <StayFailure error={templates.error} retry={() => void templates.refetch()} />;
  const audience = preview.data;
  return (
    <div className="space-y-5">
      <SectionCard title="Campaign message">
        <p className="mb-4 text-sm text-text-muted">
          Choose approved wording for guests currently in house, or invite guests who checked out in
          the last seven days to review their stay.
        </p>
        <div className="flex flex-wrap items-end gap-3">
          {templates.data.length ? (
            <Choice
              label="Approved template"
              value={templateId}
              disabled={launch.isPending}
              onChange={(e) => {
                launch.reset();
                setTemplate(e.target.value);
              }}
            >
              <option value="" disabled>
                Choose a message
              </option>
              {templates.data.map((t) => (
                <option key={t.id} value={t.id}>
                  {moments[t.moment]} · {channels[t.channel]} · {languages[t.language]} · v
                  {t.version}
                </option>
              ))}
            </Choice>
          ) : (
            <p className="py-3 text-sm">
              Approve an in-stay or review request template to get started.
            </p>
          )}
          <TemplatesLink branchId={branchId} />
        </div>
        {template && (
          <p
            dir={template.language === 'UR' ? 'rtl' : 'ltr'}
            lang={template.language.toLowerCase()}
            className="mt-5 whitespace-pre-wrap break-words text-sm leading-7"
          >
            {template.body}
          </p>
        )}
      </SectionCard>
      {template && (
        <SectionCard title="Eligible audience">
          {preview.isPending ? (
            <StayLoading label="Checking consent…" />
          ) : preview.error ? (
            <StayFailure error={preview.error} retry={() => void preview.refetch()} />
          ) : (
            audience && (
              <>
                <p className="text-sm">
                  {audience.total} eligible guests. {audience.quiet} waiting for quiet hours to end.
                </p>
                <p className="my-2 text-sm text-text-muted">
                  Only guests with current marketing permission in this language and channel
                  qualify. Already rendered messages are excluded. Each batch contains up to 25
                  guests.
                </p>
                <ul className="my-3 flex flex-wrap gap-2">
                  {audience.recipients.map((r) => (
                    <li key={r.id}>
                      <Link
                        className={buttonVariants({ variant: 'outline', size: 'touch' })}
                        href={
                          '/hotel/upsell?' + new URLSearchParams({ branchId, reservationId: r.id })
                        }
                      >
                        {r.code}
                      </Link>
                    </li>
                  ))}
                </ul>
                <Button
                  size="touch"
                  disabled={support || !audience.total || launch.isPending || preview.isFetching}
                  onClick={() =>
                    launch.mutate({
                      branchId,
                      templateId,
                      reservationIds: audience.recipients.map((r) => r.id),
                    })
                  }
                >
                  {launch.isPending ? 'Rendering…' : 'Render batch in sandbox'}
                </Button>
                <p className="mt-2 text-sm text-text-muted">
                  Messages stay in the reservation outbox. Guests receive nothing.
                </p>
              </>
            )
          )}
          <Outcome
            mutation={launch}
            message={
              launch.data
                ? launch.data.rendered +
                  ' rendered and ' +
                  launch.data.skipped +
                  ' skipped after rechecking consent.'
                : ''
            }
          />
        </SectionCard>
      )}
    </div>
  );
}
