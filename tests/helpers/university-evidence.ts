import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/** Seed the pre-reviewed evidence for suites testing post-admissions behavior. */
export async function verifiedUniversityEvidence(
  db: ScopedDb,
  org: string,
  person: string,
  reviewer: string
) {
  await db.$queryRaw`SELECT set_config('app.current_user_id',${reviewer},true)`;
  await db.$executeRaw`UPDATE university_people SET identity_kind='CNIC',identity_ciphertext='fixture',verified_identity_key=${person} WHERE organization_id=${org} AND id=${person}`;
  await db.$executeRaw`INSERT INTO university_identity_reviews(organization_id,person_id,actor_id,revision,kind,reason) VALUES(${org},${person},${reviewer},1,'VERIFIED','Verified fixture')`;
  for (const label of ['Identity', 'Qualification']) {
    const [d] = await db.$queryRaw<
      { id: string }[]
    >`INSERT INTO university_documents(organization_id,person_id,label,filename,mime,file_hash,byte_size,complete)
      VALUES(${org},${person},${label},'test.pdf','application/pdf','fixture',1,true) RETURNING id`;
    await db.$executeRaw`INSERT INTO university_document_reviews(organization_id,document_id,identity_revision,actor_id,reason,decision)
      VALUES(${org},${d.id},1,${reviewer},'Verified fixture','VERIFIED')`;
  }
}
