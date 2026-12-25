import 'server-only';
import { z } from 'zod';
import type { UniversityContext } from './office-types';

type Input = Record<string, string>;
const reference = z.string().trim().min(1).max(160);
const day = z.iso.date();

export async function checkInHostel(ctx: UniversityContext, input: Input) {
  const allocation = reference.parse(input.allocationId);
  const bed = reference.parse(input.bed).toUpperCase();
  const [room] = await ctx.db.$queryRaw<{ resource_id: string; bed: string | null }[]>`
    SELECT a.resource_id,a.bed FROM university_service_allocations a JOIN university_service_resources r
    ON (r.organization_id,r.id)=(a.organization_id,a.resource_id)
    WHERE a.organization_id=${ctx.organizationId} AND a.id=${allocation} AND r.kind='HOSTEL'
    AND a.released_at IS NULL AND (now() AT TIME ZONE 'Asia/Karachi')::date BETWEEN a.starts_on AND a.ends_on
    FOR UPDATE OF a,r`;
  if (!room || (room.bed && room.bed !== bed))
    throw new Error('Choose a current hostel allocation without a different assigned bed.');
  if (!room.bed) {
    const changed = await ctx.db
      .$executeRaw`UPDATE university_service_allocations SET bed=${bed}, checked_in_at=now()
      WHERE organization_id=${ctx.organizationId} AND id=${allocation} AND NOT EXISTS(
        SELECT 1 FROM university_service_allocations WHERE organization_id=${ctx.organizationId}
        AND resource_id=${room.resource_id} AND bed=${bed} AND released_at IS NULL)`;
    if (!changed)
      throw new Error('This bed is already occupied. Check out the prior resident first.');
  }
  return { status: 'CHECKED_IN', bed };
}

export async function issueTransportPass(ctx: UniversityContext, input: Input) {
  const allocation = reference.parse(input.allocationId),
    pass = reference.parse(input.passNumber).toUpperCase(),
    stop = reference.parse(input.routeStop);
  const [row] = await ctx.db.$queryRaw<{ pass_number: string }[]>`
    UPDATE university_service_allocations a SET pass_number=${pass},route_stop=${stop}
    FROM university_service_resources r WHERE (r.organization_id,r.id)=(a.organization_id,a.resource_id)
      AND a.organization_id=${ctx.organizationId} AND a.id=${allocation} AND r.kind='TRANSPORT'
      AND a.released_at IS NULL AND a.ends_on >= (now() AT TIME ZONE 'Asia/Karachi')::date
      AND (a.pass_number IS NULL OR (a.pass_number=${pass} AND a.route_stop=${stop}))
    RETURNING a.pass_number,r.label AS route,a.route_stop,a.starts_on::text,a.ends_on::text`;
  if (!row)
    throw new Error('Choose a current or future transport allocation without a different pass.');
  return row;
}

export async function verifyTransportPass(ctx: UniversityContext, input: Input) {
  const [pass] = await ctx.db.$queryRaw<Record<string, unknown>[]>`
    SELECT p.full_name,r.label AS route,a.route_stop,a.ends_on::text AS expires
    FROM university_service_allocations a
    JOIN university_service_resources r ON (r.organization_id,r.id)=(a.organization_id,a.resource_id)
    JOIN university_people p ON (p.organization_id,p.id)=(a.organization_id,a.person_id)
    WHERE a.organization_id=${ctx.organizationId} AND a.pass_number=${reference.parse(input.passNumber).toUpperCase()}
      AND r.kind='TRANSPORT' AND a.released_at IS NULL
      AND (now() AT TIME ZONE 'Asia/Karachi')::date BETWEEN a.starts_on AND a.ends_on`;
  if (!pass) throw new Error('This pass is not valid today.');
  return { status: 'VALID', ...pass };
}

export async function addLibraryItem(ctx: UniversityContext, input: Input) {
  const barcode = reference.parse(input.barcode),
    title = reference.parse(input.title);
  await ctx.db.$executeRaw`INSERT INTO university_library_items(organization_id,barcode,title)
    VALUES(${ctx.organizationId},${barcode},${title}) ON CONFLICT DO NOTHING`;
  const [item] = await ctx.db.$queryRaw<
    { title: string }[]
  >`SELECT title FROM university_library_items
    WHERE organization_id=${ctx.organizationId} AND barcode=${barcode} FOR UPDATE`;
  if (!item || item.title !== title)
    throw new Error('This barcode is unavailable or belongs to a different title.');
  return { barcode, title };
}

export async function reserveLibraryItem(ctx: UniversityContext, input: Input) {
  const barcode = reference.parse(input.barcode),
    until = day.parse(input.reservedUntil),
    person = reference.parse(input.personId);
  const [item] = await ctx.db.$queryRaw<Record<string, unknown>[]>`
    UPDATE university_library_items SET reserved_for=${person},reserved_until=${until}::date
    WHERE organization_id=${ctx.organizationId} AND barcode=${barcode}
      AND ${until}::date>=(now() AT TIME ZONE 'Asia/Karachi')::date
      AND (reserved_for IS NULL OR reserved_for=${person} OR reserved_until<(now() AT TIME ZONE 'Asia/Karachi')::date)
      AND NOT EXISTS(SELECT 1 FROM university_library_loans WHERE organization_id=${ctx.organizationId}
          AND barcode=${barcode} AND returned_at IS NULL AND person_id=${person})
    RETURNING title,barcode,reserved_until::text`;
  if (!item)
    throw new Error(
      'Choose a catalogued item available to this student and a current or future hold date.'
    );
  return item;
}

export async function renewLibraryLoan(ctx: UniversityContext, input: Input) {
  const barcode = reference.parse(input.barcode),
    due = day.parse(input.dueOn);
  const [hold] = await ctx.db.$queryRaw<{ reserved: boolean }[]>`
    SELECT coalesce(reserved_until>=(now() AT TIME ZONE 'Asia/Karachi')::date,false) AS reserved
    FROM university_library_items WHERE organization_id=${ctx.organizationId} AND barcode=${barcode} FOR UPDATE`;
  if (!hold) throw new Error('Check the catalogue and reservation access before renewal.');
  if (hold.reserved) throw new Error('A reservation prevents renewal.');
  const [updated] = await ctx.db.$queryRaw<Record<string, unknown>[]>`
    UPDATE university_library_loans SET due_on=${due}::date, renewals=renewals+1
    WHERE organization_id=${ctx.organizationId} AND barcode=${barcode} AND returned_at IS NULL
      AND due_on<${due}::date AND ${due}::date>=(now() AT TIME ZONE 'Asia/Karachi')::date
      AND EXISTS (SELECT 1 FROM university_student_programs p WHERE p.organization_id=${ctx.organizationId}
        AND p.person_id=university_library_loans.person_id AND p.status='ACTIVE')
    RETURNING title, barcode,due_on::text,renewals`;
  if (!updated) throw new Error('Choose an active student loan and a later return date.');
  return updated;
}
