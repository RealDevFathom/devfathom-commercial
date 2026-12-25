/** Local, disposable data only. Run after prisma/sync-catalog.ts. */
import { hash } from 'bcryptjs';
import { withPlatformDb, withOrganizationDefaults } from '../src/lib/tenancy/scoped-db';
import {
  defaultDepartmentRowsForVertical,
  roleTemplatesForVertical,
} from '../src/lib/vertical-catalog';
import { db } from '../src/lib/db';

async function main() {
  const target = new URL(process.env.DATABASE_URL!);
  const secret = process.env.UNIVERSITY_DEMO_PASSWORD;
  if (
    !['127.0.0.1', 'localhost'].includes(target.hostname) ||
    !target.pathname.endsWith('_test') ||
    !secret ||
    secret.length < 16
  )
    throw new Error(
      'Use a local _test database and set a disposable UNIVERSITY_DEMO_PASSWORD of at least 16 characters.'
    );
  const password = await hash(secret, 12);
  await withPlatformDb(async (tx) => {
    const { id: packageId } = await tx.platformPackage.findUniqueOrThrow({
      where: { key: 'university-integrated' },
    });
    const { id: org } = await tx.organization.create({
      data: {
        slug: 'pilot',
        legalName: 'Pilot University',
        displayName: 'Pilot University',
        vertical: 'UNIVERSITY',
        status: 'ACTIVE',
        deploymentMode: 'SHARED',
        currency: 'PKR',
        timezone: 'Asia/Karachi',
        packageId,
        seatLimit: 250,
        activatedAt: new Date(),
      },
    });
    await withOrganizationDefaults(tx, org, async (t) => {
      await t.organizationDepartment.createMany({
        data: defaultDepartmentRowsForVertical('UNIVERSITY').map((row) => ({
          ...row,
          organizationId: org,
        })),
      });
      for (const role of roleTemplatesForVertical('UNIVERSITY')) {
        const key = role.key;
        const { id } = await t.organizationRole.create({
          data: {
            organizationId: org,
            key,
            name: role.name,
            isSystem: true,
            permissions: {
              create: role.capabilities.map((capability) => ({
                organizationId: org,
                capability,
                effect: 'ALLOW',
              })),
            },
          },
        });
        const user = await t.user.create({
          data: {
            organizationId: org,
            organizationRoleId: id,
            role: key === 'university-admin' ? 'ADMIN' : 'EMPLOYEE',
            department: 'REGISTRY',
            title: role.name,
            name: role.name,
            status: 'ACTIVE',
            password,
            email: key + '@pilot.example.test',
          },
        });
        await t.$executeRaw`INSERT INTO university_staff_scopes(organization_id,user_id,level) VALUES(${org},${user.id},'INSTITUTION')`;
      }
      await t.$executeRaw`INSERT INTO university_identity_reviewers(organization_id,user_id,designated_by,reason,active)
        SELECT ${org},u.id,a.id,'Synthetic reviewer appointment',true FROM users u JOIN users a ON a."organizationId"=u."organizationId"
        WHERE u."organizationId"=${org} AND u.email='university-admissions-officer@pilot.example.test' AND a.email='university-admin@pilot.example.test'`;
      await t.$executeRaw`INSERT INTO university_campuses(organization_id,id,name,recognition_ref) VALUES(${org},'main','Main campus','Synthetic campus')`;
      await t.$executeRaw`INSERT INTO university_programs(organization_id,id,campus_id,name,code,pqr_reference,accreditation_reference,valid_from,valid_to)
        VALUES(${org},'computing','main','BS Computer Science','BSCS','Sample PQR','Sample accreditation',current_date-2000,current_date+2000)`;
      await t.$executeRaw`INSERT INTO university_intakes(organization_id,id,program_id,label,curriculum_version,required_credits,pass_mark,capacity,opens_on,closes_on,starts_on,status)
        VALUES(${org},'current','computing','Current semester','1',6,50,25000,current_date-75,current_date-30,current_date-15,'APPROVED'),
        (${org},'next','computing','Next semester','2',6,50,100,current_date-10,current_date+25,current_date+45,'APPROVED')`;
      await t.$executeRaw`INSERT INTO university_courses(organization_id,id,intake_id,code,name,credits,required)
        SELECT ${org},i.id||'-'||c.code,i.id,c.code,c.name,3,true FROM university_intakes i
        CROSS JOIN (VALUES ('CS101','Programming'),('CS102','Discrete mathematics')) c(code,name) WHERE i.organization_id=${org}`;
      await t.$executeRaw`INSERT INTO university_terms(organization_id,term,starts_on,ends_on,register_from,register_until,drop_until,max_credits)
       VALUES(${org},'Spring',current_date-15,current_date+130,current_date-25,current_date+10,current_date+15,18)`;
      await t.$executeRaw`INSERT INTO university_sections(organization_id,id,intake_id,course_id,instructor_id,term,label,room,weekday,start_minute,end_minute,capacity)
        SELECT ${org},c.code,'current',c.id,u.id,'Spring',c.code||' A','Lab 1',CASE WHEN c.code='CS101' THEN 1 ELSE 3 END,540,600,60
        FROM university_courses c JOIN users u ON u."organizationId"=c.organization_id AND u.email='university-instructor@pilot.example.test'
        WHERE c.organization_id=${org} AND c.intake_id='current'`;
      await t.$executeRaw`INSERT INTO university_people(organization_id,id,email,full_name)
        SELECT ${org},'learner-'||i,'student-'||i||'@pilot.example.test','Sample student '||i FROM generate_series(1,32) i`;
      await t.$executeRaw`INSERT INTO university_applications(organization_id,person_id,intake_id,status)
        SELECT ${org},id,'current','MATRICULATED' FROM university_people WHERE organization_id=${org}`;
      await t.$executeRaw`INSERT INTO university_student_programs(organization_id,person_id,intake_id)
        SELECT ${org},id,'current' FROM university_people WHERE organization_id=${org}`;
      await t.$executeRaw`INSERT INTO university_enrollments(organization_id,person_id,section_id,status)
        SELECT ${org},id,'CS101','ENROLLED' FROM university_people WHERE organization_id=${org}`;
    });
  });
  console.log('Provisioned pilot on the local test database.');
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
