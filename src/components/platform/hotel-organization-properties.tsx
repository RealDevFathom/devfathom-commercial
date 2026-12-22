import {
  PlatformCommandForm,
  type CommandField,
} from '@/components/platform/platform-command-form';
import { StatusPill } from '@/components/ui/status-pill';
import type { Prisma } from '@/generated/prisma/client';
import { resolvePlatformOrganizationEntitlements } from '@/lib/entitlements';
import { HOTEL_PROPERTIES_LIMIT, resolveEntitlementLimit } from '@/lib/entitlement-limits';
import { hotelEvidence, evaluateHotelOnboarding } from '@/lib/hotel/onboarding-checklist';
import { HOTEL_PROPERTY_MODE_LABELS } from '@/lib/hotel/property';
import { activeHotelManager } from '@/lib/platform/hotel-provisioning';
import { HOTEL_ROLE_KEYS } from '@/lib/platform/hotel-property-maintenance';
import { ianaTimezoneOptions } from '@/lib/platform/timezones';

export async function loadHotelProperties(db: Prisma.TransactionClient, organizationId: string) {
  const [snapshot, roleCount, properties] = await Promise.all([
    resolvePlatformOrganizationEntitlements(organizationId, db),
    db.organizationRole.count({ where: { organizationId, key: { in: [...HOTEL_ROLE_KEYS] } } }),
    db.hotelProperty.findMany({
      where: { organizationId },
      orderBy: [{ name: 'asc' }, { branchId: 'asc' }],
      select: {
        branchId: true,
        name: true,
        addressLine: true,
        city: true,
        mode: true,
        modeOverrides: true,
        timezone: true,
        checkInTime: true,
        checkOutTime: true,
        auditTime: true,
        businessDatePolicy: true,
        taxProfileId: true,
        taxConfiguration: true,
        active: true,
        assignments: { where: activeHotelManager(organizationId), take: 1, select: { id: true } },
        _count: {
          select: {
            roomTypes: { where: { active: true } },
            functionSpaces: { where: { active: true } },
            assignments: {
              where: {
                active: true,
                user: { status: { in: ['ACTIVE', 'ON_LEAVE'] } },
                role: { key: { in: [...HOTEL_ROLE_KEYS] } },
              },
            },
          },
        },
      },
    }),
  ]);
  const capacity = resolveEntitlementLimit(snapshot.limits, HOTEL_PROPERTIES_LIMIT);
  return {
    max:
      capacity.status === 'configured' && snapshot.enabledModules.includes('hotel-core')
        ? capacity.value
        : 0,
    active: properties.filter(({ active }) => active).length,
    properties: properties.map((p) => {
      const checklist = evaluateHotelOnboarding(
        organizationId,
        hotelEvidence(
          p,
          roleCount,
          HOTEL_ROLE_KEYS.length,
          p._count.roomTypes,
          p._count.functionSpaces
        )
      );
      return {
        branchId: p.branchId,
        name: p.name,
        mode: HOTEL_PROPERTY_MODE_LABELS[p.mode],
        city: p.city,
        active: p.active,
        assignments: p._count.assignments,
        pending: [
          ...checklist.blocking.map(({ label }) => label),
          ...(p.assignments.length ? [] : ['Property administrator assignment']),
        ],
      };
    }),
  };
}

export function HotelOrganizationProperties({
  organization,
  data,
  canManage,
}: {
  organization: {
    id: string;
    timezone: string;
    status: string;
    users: { id: string; name: string; email: string; role: string; status: string }[];
    roles: { id: string; key: string; name: string }[];
  };
  data: Awaited<ReturnType<typeof loadHotelProperties>>;
  canManage: boolean;
}) {
  const activeUsers = organization.users.filter(
    ({ status }) => status === 'ACTIVE' || status === 'ON_LEAVE'
  );
  const administratorChoices = activeUsers.filter(({ role }) => role === 'ADMIN');
  const option = ({ id, name, email }: (typeof activeUsers)[number]) => ({
    value: id,
    label: `${name} · ${email}`,
  });
  const orgField: CommandField = {
    type: 'hidden',
    name: 'organizationId',
    label: 'Organization',
    defaultValue: organization.id,
  };
  const reason: CommandField = {
    name: 'reason',
    type: 'textarea',
    label: 'Operator reason',
    required: true,
    minLength: 10,
    maxLength: 500,
  };
  const mayOperate = ['ACTIVE', 'ONBOARDING', 'GRACE'].includes(organization.status);
  const full = data.active >= data.max;
  return (
    <div className="mt-4 space-y-4">
      <p className="text-sm text-text-body">
        {data.active} of {data.max} active properties. Each property needs its own setup and an
        assigned administrator.
      </p>
      <ul className="divide-y divide-border-default">
        {data.properties.map((property) => {
          const target: CommandField = {
            type: 'hidden',
            name: 'branchId',
            label: 'Property',
            defaultValue: property.branchId,
          };
          return (
            <li className="space-y-2 py-4" key={property.branchId}>
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="break-words font-semibold">{property.name}</h3>
                <StatusPill status={property.active ? 'Active' : 'Out of service'} />
              </div>
              <p className="text-sm text-text-muted">
                {property.mode} · {property.city} · {property.assignments} staff assigned
              </p>
              {property.pending.length > 0 && (
                <p className="text-sm text-warning">
                  Finish {property.pending.join(', ').toLowerCase()}.
                </p>
              )}
              {canManage && (
                <details>
                  <summary className="cursor-pointer py-3 text-sm font-semibold focus-visible:ring-2 focus-visible:ring-ring">
                    Manage {property.name}
                  </summary>
                  <div className="space-y-5">
                    <PlatformCommandForm
                      title="Restore a property assignment"
                      description="The member keeps their existing workspace permissions. This assignment determines which ones they can use here."
                      submitLabel="Restore assignment"
                      action="organization.hotelproperty.recover"
                      confirm={`Set this member’s assignment at ${property.name}?`}
                      fields={[
                        orgField,
                        target,
                        {
                          name: 'userId',
                          type: 'select',
                          label: 'Member',
                          options: activeUsers.map(option),
                          required: true,
                        },
                        {
                          name: 'organizationRoleId',
                          type: 'select',
                          label: 'Property role',
                          required: true,
                          options: organization.roles
                            .filter(({ key }) => HOTEL_ROLE_KEYS.includes(key))
                            .map(({ id, name }) => ({ value: id, label: name })),
                        },
                        reason,
                      ]}
                    />
                    {property.active ? (
                      <PlatformCommandForm
                        action="organization.hotelproperty.deactivate"
                        submitLabel="Take out of service"
                        confirm={`Take ${property.name} out of service? Staff will lose access until you reactivate this property.`}
                        description="Taking this property out of service suspends staff access. Its assignments are retained."
                        fields={[orgField, target, reason]}
                      />
                    ) : mayOperate && !full ? (
                      <PlatformCommandForm
                        action="organization.hotelproperty.reactivate"
                        submitLabel="Return to service"
                        confirm={`Restore staff access to ${property.name}?`}
                        fields={[orgField, target, reason]}
                      />
                    ) : (
                      <p className="text-sm text-text-muted">
                        Reactivation needs a working workspace and an available property slot.
                      </p>
                    )}
                  </div>
                </details>
              )}
            </li>
          );
        })}
      </ul>
      {canManage && mayOperate && !full && (
        <details>
          <summary className="cursor-pointer py-3 text-sm font-semibold focus-visible:ring-2 focus-visible:ring-ring">
            Add a property
          </summary>
          <PlatformCommandForm
            action="organization.hotelproperty.create"
            submitLabel="Create property"
            description="The selected administrator gets access to set up this property. Complete its tax, audit and inventory settings before taking bookings."
            fields={[
              orgField,
              {
                name: 'name',
                label: 'Property name',
                minLength: 2,
                maxLength: 160,
                required: true,
              },
              { name: 'addressLine', label: 'Address', maxLength: 300, required: true },
              { name: 'city', label: 'City', maxLength: 120, required: true },
              {
                name: 'timezone',
                type: 'searchable-select',
                label: 'Property timezone',
                defaultValue: organization.timezone,
                required: true,
                options: ianaTimezoneOptions(),
              },
              {
                name: 'bookingEngineSlug',
                label: 'Booking page address',
                help: 'Use a unique address such as gulberg-suites with letters, numbers and hyphens.',
                required: true,
                minLength: 3,
                maxLength: 64,
              },
              {
                name: 'userId',
                type: 'select',
                label: 'Property administrator',
                required: true,
                options: administratorChoices.map(option),
              },
              reason,
            ]}
          />
        </details>
      )}
    </div>
  );
}
