import { randomUUID } from 'node:crypto';
import { hasModule } from '@/lib/entitlements';
import { recoveryActions } from './account-recovery';
import type { UniversityOffice } from './office-types';

const field = (name: string, label: string, required = true) => ({ name, label, required });

export const scopesOffice: UniversityOffice = {
  title: 'Faculties and staff access',
  description:
    'Organize academic departments and assign the campuses or units each staff member may administer.',
  moduleKey: 'university-core',
  roles: ['university-admin'],
  read: async (ctx) => {
    const units = await ctx.db.$queryRaw<
      Record<string, unknown>[]
    >`SELECT u.id,u.name,u.level,c.name AS campus,u.parent_id FROM university_units u JOIN university_campuses c ON (c.organization_id,c.id)=(u.organization_id,u.campus_id) WHERE u.organization_id=${ctx.organizationId} ORDER BY c.name,u.name`;
    const grants = await ctx.db.$queryRaw<
      Record<string, unknown>[]
    >`SELECT s.id,s.user_id,w.name AS staff,s.level,c.name AS campus,u.name AS unit FROM university_staff_scopes s JOIN users w ON (w."organizationId",w.id)=(s.organization_id,s.user_id) LEFT JOIN university_campuses c ON (c.organization_id,c.id)=(s.organization_id,s.campus_id) LEFT JOIN university_units u ON (u.organization_id,u.id)=(s.organization_id,s.unit_id) WHERE s.organization_id=${ctx.organizationId} ORDER BY w.name,s.level LIMIT 500`;
    const reviewers = await ctx.db.$queryRaw<
      Record<string, unknown>[]
    >`SELECT 'Identity reviewer' AS record, w.name AS staff,r.active,r.designated_at FROM university_identity_reviewers r
      JOIN users w ON (w."organizationId",w.id)=(r.organization_id,r.user_id) WHERE r.organization_id=${ctx.organizationId} ORDER BY w.name LIMIT 500`;
    const recoveries = await ctx.db.$queryRaw<
      Record<string, unknown>[]
    >`SELECT 'Account recovery' AS record,p.full_name,r.new_email,r.status,r.expires_at, u.name AS requester
      FROM university_account_recoveries r JOIN university_people p ON (p.organization_id,p.id)=(r.organization_id,r.person_id)
      JOIN users u ON (u."organizationId",u.id)=(r.organization_id,r.requested_by)
      WHERE r.organization_id=${ctx.organizationId} AND r.status IN ('PENDING','APPROVED') AND expires_at>now() ORDER BY requested_at LIMIT 100`;
    const announcements = await ctx.db.$queryRaw<
      Record<string, unknown>[]
    >`SELECT 'Announcement' AS record, message_en,message_ur,count(*)::int AS recipients,
      count(sent_at)::int AS sent, count(read_at)::int AS opened, min(created_at) AS published FROM university_learner_notices
      WHERE organization_id=${ctx.organizationId} AND kind='ANNOUNCEMENT' GROUP BY source_key,message_en,message_ur ORDER BY published DESC LIMIT 20`;
    return [...recoveries, ...reviewers, ...units, ...grants, ...announcements];
  },
  actions: [
    {
      key: 'designate-reviewer',
      label: 'Manage identity reviewers',
      fields: [
        field('userId', 'Admissions reviewer'),
        {
          name: 'access',
          label: 'Identity access',
          options: ['Revoke', 'Designate'],
          required: true,
        },
        field('reason', 'Designation reference'),
      ],
      run: async (ctx, input) => {
        if (!ctx.admin || ctx.userId === input.userId)
          throw new Error('Ask another administrator to manage this designation.');
        if (!input.reason.trim() || input.reason.length > 500)
          throw new Error('Enter a designation reference of up to 500 characters.');
        if (
          input.access === 'Designate' &&
          ctx.entitlements &&
          !hasModule(ctx.entitlements, 'university-admissions')
        )
          throw new Error('Enable admissions before designating reviewers.');
        const [result] = await ctx.db.$queryRaw<
          { active: boolean }[]
        >`INSERT INTO university_identity_reviewers(organization_id,user_id,designated_by,reason,active)
        SELECT u."organizationId",u.id,${ctx.userId},${input.reason},${input.access === 'Designate'} FROM users u
        JOIN organization_roles r ON (r."organizationId",r.id)=(u."organizationId",u."organizationRoleId")
        WHERE u."organizationId"=${ctx.organizationId} AND u.id=${input.userId} AND ( ${input.access === 'Revoke'} OR
          (u.status='ACTIVE' AND r."isSystem" AND r.key IN ('university-admin','university-admissions-officer','university-registrar')))
        ON CONFLICT(organization_id,user_id) DO UPDATE SET active=excluded.active,designated_by=excluded.designated_by,designated_at=now(),reason=excluded.reason RETURNING active`;
        if (!result)
          throw new Error(
            'Select an active admissions officer, registrar or university administrator.'
          );
        return result;
      },
    },
    ...recoveryActions,
    {
      key: 'required-evidence',
      label: 'Set required intake evidence',
      fields: [
        field('intakeId', 'Draft intake'),
        {
          name: 'additional',
          label: 'Required in addition to identity and qualification',
          required: true,
          options: ['None', 'Equivalence', 'Supporting evidence', 'Both'],
        },
      ],
      run: async (ctx, input) => {
        if (
          !ctx.admin ||
          (ctx.entitlements && !hasModule(ctx.entitlements, 'university-admissions'))
        )
          throw new Error(
            'An administrator with admissions access must set evidence requirements.'
          );
        const extra =
          input.additional === 'None'
            ? []
            : input.additional === 'Both'
              ? ['Equivalence', 'Supporting evidence']
              : [input.additional];
        const count = await ctx.db
          .$executeRaw`UPDATE university_intakes SET required_documents=ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(['Identity', 'Qualification', ...extra])}::jsonb))
          WHERE organization_id=${ctx.organizationId} AND id=${input.intakeId} AND status='DRAFT'`;
        if (!count) throw new Error('Choose a draft intake. Published requirements are fixed.');
        return { required: ['Identity', 'Qualification', ...extra].join(', ') };
      },
    },
    {
      key: 'announcement',
      label: 'Publish a bilingual announcement',
      fields: [
        {
          name: 'audience',
          label: 'Audience',
          options: ['Applicants', 'Active students', 'All learners'],
          required: true,
        },
        { ...field('english', 'Announcement in English'), type: 'textarea' },
        { ...field('urdu', 'Announcement in Urdu'), type: 'textarea' },
      ],
      confirmation:
        'Publish to this audience and queue an email notice. Do not include any personal details.',
      run: async (ctx, input) => {
        if (
          !ctx.admin ||
          !input.english.trim() ||
          !input.urdu.trim() ||
          [input.english, input.urdu].some((v) => v.length > 1000)
        )
          throw new Error('Enter both translations, up to 1,000 characters each.');
        const recipients = await ctx.db
          .$executeRaw`INSERT INTO university_learner_notices(organization_id,person_id,kind,source_key,message_en,message_ur)
          SELECT p.organization_id,p.id,'ANNOUNCEMENT',${randomUUID()},${input.english},${input.urdu} FROM university_people p
          WHERE p.organization_id=${ctx.organizationId} AND (
            (${input.audience} IN ('Applicants','All learners') AND EXISTS(SELECT FROM university_applications a WHERE (a.organization_id,a.person_id)=(p.organization_id,p.id) AND a.status<>'MATRICULATED'))
            OR (${input.audience} IN ('Active students','All learners') AND EXISTS(SELECT FROM university_student_programs s WHERE (s.organization_id,s.person_id)=(p.organization_id,p.id) AND s.status='ACTIVE')))`;
        if (!recipients) throw new Error('No learners match this audience.');
        return { recipients };
      },
    },
    {
      key: 'create-unit',
      label: 'Create a faculty or department',
      fields: [
        field('campusId', 'Campus ID'),
        field('name', 'Name'),
        field('facultyId', 'Parent faculty ID for a department', false),
      ],
      run: async (ctx, input) => {
        const parent = input.facultyId || null;
        const rows = await ctx.db
          .$queryRaw`INSERT INTO university_units(organization_id,campus_id,name,level,parent_id)
          SELECT ${ctx.organizationId}, c.id, ${input.name}, ${parent ? 'DEPARTMENT' : 'FACULTY'}, ${parent}
          FROM university_campuses c WHERE c.organization_id=${ctx.organizationId} AND c.id=${input.campusId}
          AND (${parent}::text IS NULL OR EXISTS(SELECT FROM university_units u WHERE u.organization_id=c.organization_id AND u.campus_id=c.id AND u.id=${parent} AND u.level='FACULTY'))
          RETURNING id,name,level`;
        if (!(rows as unknown[]).length) throw new Error('Check the campus and parent faculty.');
        return rows;
      },
    },
    {
      key: 'assign-program',
      label: 'Assign program to a department',
      fields: [field('programId', 'Program ID'), field('unitId', 'Department ID')],
      run: async (ctx, input) => {
        const count = await ctx.db
          .$executeRaw`UPDATE university_programs p SET unit_id=u.id FROM university_units u WHERE p.organization_id=${ctx.organizationId} AND p.id=${input.programId} AND u.organization_id=p.organization_id AND u.campus_id=p.campus_id AND u.id=${input.unitId} AND u.level='DEPARTMENT'`;
        if (count !== 1) throw new Error('Choose a department on the program’s campus.');
        return { programId: input.programId, unitId: input.unitId };
      },
    },
    {
      key: 'grant-scope',
      label: 'Assign staff coverage',
      fields: [
        field('userId', 'Staff user ID'),
        {
          name: 'level',
          label: 'Coverage',
          options: ['INSTITUTION', 'CAMPUS', 'UNIT'],
          required: true,
        },
        field('campusId', 'Campus ID for campus or unit coverage', false),
        field('unitId', 'Faculty or department ID for unit coverage', false),
      ],
      run: async (ctx, input) => {
        const campus = input.campusId || null,
          unit = input.unitId || null;
        if (
          (input.level === 'INSTITUTION' && (campus || unit)) ||
          (input.level === 'CAMPUS' && (!campus || unit)) ||
          (input.level === 'UNIT' && (!campus || !unit))
        )
          throw new Error('Choose the campus and unit that match the coverage.');
        return ctx.db
          .$queryRaw`INSERT INTO university_staff_scopes (organization_id,user_id,level,campus_id,unit_id)
         VALUES (${ctx.organizationId},${input.userId},${input.level},${campus},${unit})
         ON CONFLICT (organization_id,user_id,level,campus_id,unit_id) DO UPDATE SET level=excluded.level RETURNING id,level`;
      },
    },
    {
      key: 'revoke-scope',
      label: 'Remove staff coverage',
      fields: [field('scopeId', 'Coverage ID')],
      run: async (ctx, input) => {
        if (
          (await ctx.db
            .$executeRaw`DELETE FROM university_staff_scopes WHERE organization_id=${ctx.organizationId} AND id=${input.scopeId}`) !==
          1
        )
          throw new Error('Coverage was not found.');
        return { removed: input.scopeId };
      },
    },
  ],
};
