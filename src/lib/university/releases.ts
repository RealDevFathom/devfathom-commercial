import { grossPayroll } from './services';
import { createHash } from 'node:crypto';
import type { UniversityContext, UniversityOffice, UniversityAction } from './office-types';

const kinds = ['approve-census', 'verify-award', 'record-hec', 'payroll-export'] as const;
type Kind = (typeof kinds)[number];
const signerRoles: Record<Kind, string[]> = {
  'approve-census': ['university-registrar'],
  'verify-award': ['university-registrar', 'university-examinations-officer'],
  'record-hec': ['university-registrar', 'university-examinations-officer'],
  'payroll-export': ['university-finance-approver'],
};
const required = (name: string, label: string) => ({ name, label, required: true });
const kindField = { ...required('kind', 'Official action'), options: kinds };

export function withSigners(office: UniversityOffice): UniversityOffice {
  return {
    ...office,
    read: async (ctx) => [
      ...(await ctx.db.$queryRaw<
        Record<string, unknown>[]
      >`SELECT 'Authorized signers' AS record,s.kind,u.name AS signer,s.authority,s.appointed_at FROM university_signers s
      JOIN users u ON (u."organizationId",u.id)=(s.organization_id,s.user_id) WHERE s.organization_id=${ctx.organizationId} ORDER BY s.kind`),
      ...(await office.read(ctx)),
    ],
    actions: [
      ...office.actions,
      {
        key: 'appoint-signer',
        label: 'Appoint an official signer',
        institutionWide: true,
        fields: [
          kindField,
          required('userId', 'Staff member'),
          required('authority', 'Appointment reference'),
        ],
        async run(ctx, { kind, userId, authority }) {
          if (!ctx.admin || !kinds.includes(kind as Kind))
            throw new Error('Administrator access required.');
          const count = await ctx.db
            .$executeRaw`INSERT INTO university_signers(organization_id,kind,user_id,appointed_by,authority)
        SELECT u."organizationId",${kind},u.id,${ctx.userId},${authority} FROM users u
        JOIN organization_roles r ON (r."organizationId",r.id)=(u."organizationId",u."organizationRoleId")
        JOIN university_staff_scopes s ON (s.organization_id,s.user_id)=(u."organizationId",u.id) AND s.level='INSTITUTION'
        WHERE u."organizationId"=${ctx.organizationId} AND u.id=${userId} AND u.status='ACTIVE' AND r."isSystem" AND r.key=ANY(${signerRoles[kind as Kind]}::text[])
        ON CONFLICT(organization_id,kind) DO UPDATE SET user_id=excluded.user_id, appointed_by=excluded.appointed_by, authority=excluded.authority, appointed_at=now()`;
          if (!count)
            throw new Error(
              'Choose an active institution-wide officer with the required signing role.'
            );
          return { kind, authority };
        },
      },
      {
        key: 'remove-signer',
        label: 'Withdraw signing authority',
        institutionWide: true,
        fields: [kindField],
        confirmation: 'I understand official release will stop until a replacement is appointed.',
        async run(ctx, { kind }) {
          if (!ctx.admin) throw new Error('Administrator access required.');
          await ctx.db
            .$executeRaw`DELETE FROM university_signers WHERE organization_id=${ctx.organizationId} AND kind=${kind}`;
          return { kind };
        },
      },
    ],
  };
}
async function authority(ctx: UniversityContext, kind: Kind) {
  const [appointment] = await ctx.db.$queryRaw<
    { authority: string }[]
  >`SELECT authority FROM university_signers WHERE organization_id=${ctx.organizationId} AND kind=${kind} AND user_id=${ctx.userId} FOR SHARE`;
  if (!appointment || !signerRoles[kind].includes(ctx.roleKey))
    throw new Error('An institution-appointed signer is required.');
  return appointment.authority;
}
type Fields = Record<string, string>;
function fingerprint(input: Fields, output?: unknown) {
  return createHash('sha256')
    .update(JSON.stringify([Object.entries(input).sort(([a], [b]) => a.localeCompare(b)), output]))
    .digest('hex');
}
// Only the signer receives the CSV. Recompute it at release so a changed payroll
// cannot be signed under an earlier preparation.
function prepare(action: UniversityAction, kind: Kind): UniversityAction {
  return {
    ...action,
    institutionWide: true,
    label: 'Prepare for signature · ' + action.label,
    async run(ctx, fields) {
      const preview = kind === 'payroll-export' ? await grossPayroll(ctx, fields) : undefined;
      if (preview && !preview.appointments)
        throw new Error('No staff appointments fall in this month.');
      const [row] = await ctx.db.$queryRaw<
        { reference: string }[]
      >`INSERT INTO university_releases(organization_id,kind,details,fingerprint,prepared_by)
      VALUES(${ctx.organizationId},${kind},${JSON.stringify(fields)}::jsonb,${fingerprint(fields, preview)},${ctx.userId})
      RETURNING left(id,12) AS reference`;
      return { ...row, status: 'Pending independent signature' };
    },
  };
}
function sign(action: UniversityAction, kind: Kind): UniversityAction {
  return {
    key: 'sign-' + kind,
    label: 'Sign and release · ' + action.label,
    institutionWide: true,
    strictRoles: true,
    roles: signerRoles[kind],
    fields: [required('reference', 'Pending release reference')],
    confirmation: 'I have reviewed this record and authorize its release.',
    async run(ctx, input) {
      const appointment = await authority(ctx, kind);
      const rows = await ctx.db.$queryRaw<
        { id: string; details: Fields; fingerprint: string; prepared_by: string }[]
      >`
        SELECT id,details,fingerprint,prepared_by FROM university_releases
         WHERE organization_id=${ctx.organizationId} AND kind=${kind} AND left(id,12)=${input.reference}
         AND signed_at IS NULL FOR UPDATE`;
      const row = rows[0];
      if (rows.length !== 1 || row.prepared_by === ctx.userId)
        throw new Error('Select one pending record prepared by another officer.');
      const output = await action.run(ctx, row.details);
      if (
        fingerprint(row.details, kind === 'payroll-export' ? output : undefined) !== row.fingerprint
      )
        throw new Error('The prepared contents changed. Prepare a new record.');
      await ctx.db
        .$executeRaw`UPDATE university_releases SET signed_by=${ctx.userId}, signed_at=now(),authority=${appointment} WHERE organization_id=${ctx.organizationId} AND id=${row.id}`;
      return output;
    },
  };
}
// A queue item disappears when it is signed. Allow the original, still-authorized
// signer to recover the identical CSV without issuing another release.
const downloadPayroll: UniversityAction = {
  key: 'download-payroll',
  label: 'Download signed payroll',
  institutionWide: true,
  strictRoles: true,
  roles: signerRoles['payroll-export'],
  fields: [required('month', 'Payroll month (YYYY-MM)')],
  async run(ctx, input) {
    await authority(ctx, 'payroll-export');
    const payroll = await grossPayroll(ctx, input);
    const [release] = await ctx.db.$queryRaw<{ ok: boolean }[]>`
      SELECT true AS ok FROM university_releases
      WHERE organization_id=${ctx.organizationId} AND kind='payroll-export'
        AND signed_by=${ctx.userId} AND signed_at IS NOT NULL
        AND fingerprint=${fingerprint({ month: input.month }, payroll)}
      LIMIT 1`;
    if (!release)
      throw new Error(
        'No matching payroll signed by you. Check the month and whether the appointments have changed.'
      );
    return payroll;
  },
};
export function withReleases(office: UniversityOffice): UniversityOffice {
  const actions = office.actions.flatMap((action): UniversityAction[] => {
    if (!kinds.includes(action.key as Kind)) return [action];
    const kind = action.key as Kind;
    // The census already has an immutable prepared snapshot and distinct approver.
    if (kind === 'approve-census')
      return [
        {
          ...action,
          strictRoles: true,
          institutionWide: true,
          async run(ctx, input) {
            await authority(ctx, kind);
            return action.run(ctx, input);
          },
        },
      ];
    const release = [prepare(action, kind), sign(action, kind)];
    if (kind === 'payroll-export') release.push(downloadPayroll);
    return release;
  });
  return {
    ...office,
    actions,
    read: async (ctx) => {
      const allowed = office.actions
        .filter(
          (a) => kinds.includes(a.key as Kind) && (ctx.admin || a.roles?.includes(ctx.roleKey))
        )
        .map((a) => a.key);
      const pending = allowed.length
        ? await ctx.db.$queryRaw<Record<string, unknown>[]>`
      SELECT 'Pending signatures' AS record, left(r.id,12) AS reference, r.kind, r.details, u.name AS preparer, r.prepared_at
      FROM university_releases r JOIN users u ON (u."organizationId",u.id)=(r.organization_id,r.prepared_by)
      WHERE r.organization_id=${ctx.organizationId} AND r.kind=ANY(${allowed}::text[]) AND r.signed_at IS NULL ORDER BY r.prepared_at LIMIT 100`
        : [];
      return [...pending, ...(await office.read(ctx))];
    },
  };
}
