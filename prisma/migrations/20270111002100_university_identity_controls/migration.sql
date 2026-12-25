BEGIN;
SET LOCAL lock_timeout = '5s';

-- Evidence requirements are selected while an intake is in draft.
ALTER TABLE university_intakes ADD COLUMN IF NOT EXISTS required_documents text[] NOT NULL DEFAULT ARRAY['Identity','Qualification'];
ALTER TABLE university_people ADD COLUMN IF NOT EXISTS verified_identity_key text;
CREATE UNIQUE INDEX IF NOT EXISTS university_verified_identity ON university_people(organization_id, verified_identity_key);
ALTER TABLE university_identity_reviews ADD COLUMN IF NOT EXISTS feedback text;

CREATE TABLE IF NOT EXISTS university_identity_reviewers (
  organization_id text NOT NULL, user_id text NOT NULL, designated_by text NOT NULL,
  designated_at timestamptz NOT NULL DEFAULT now(), reason text NOT NULL, active boolean NOT NULL,
  PRIMARY KEY (organization_id,user_id),
  FOREIGN KEY (organization_id,user_id) REFERENCES users("organizationId",id),
  FOREIGN KEY (organization_id,designated_by) REFERENCES users("organizationId",id),
  CHECK (user_id<>designated_by)
);

CREATE TABLE IF NOT EXISTS university_document_reviews (
  organization_id text NOT NULL, id text NOT NULL DEFAULT gen_random_uuid()::text, document_id text NOT NULL,
  identity_revision integer NOT NULL, actor_id text NOT NULL, reason text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('VERIFIED','CORRECTION')), feedback text,
  reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,id),
  FOREIGN KEY (organization_id,document_id) REFERENCES university_documents(organization_id,id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id,actor_id) REFERENCES users("organizationId",id),
  CHECK ((decision='CORRECTION')=(feedback IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS university_doc_review_latest ON university_document_reviews(organization_id,document_id,identity_revision,reviewed_at DESC);

CREATE TABLE IF NOT EXISTS university_account_recoveries (
  organization_id text NOT NULL, id text NOT NULL DEFAULT gen_random_uuid()::text, person_id text NOT NULL,
  old_email text NOT NULL, new_email text NOT NULL, requested_by text NOT NULL, reason text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  decided_by text, decision_reference text, decided_at timestamptz, consumed_at timestamptz,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','COMPLETED','CANCELLED')),
  PRIMARY KEY (organization_id,id),
  FOREIGN KEY (organization_id,person_id) REFERENCES university_people(organization_id,id),
  FOREIGN KEY (organization_id,requested_by) REFERENCES users("organizationId",id),
  FOREIGN KEY (organization_id,decided_by) REFERENCES users("organizationId",id),
  CHECK (requested_by<>decided_by AND old_email<>new_email)
);
CREATE UNIQUE INDEX IF NOT EXISTS university_pending_recovery ON university_account_recoveries(organization_id,person_id) WHERE status IN ('PENDING','APPROVED');
CREATE UNIQUE INDEX IF NOT EXISTS university_recovery_address ON university_account_recoveries(organization_id,new_email) WHERE status IN ('PENDING','APPROVED');

-- A notification remains readable even if the institution's mail delivery is offline.
CREATE TABLE IF NOT EXISTS university_learner_notices (
  organization_id text NOT NULL, id text NOT NULL DEFAULT gen_random_uuid()::text, person_id text NOT NULL,
  kind text NOT NULL, source_key text NOT NULL, message_en text NOT NULL, message_ur text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), read_at timestamptz, sent_at timestamptz,
  attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,id), UNIQUE (organization_id,person_id,kind,source_key),
  FOREIGN KEY (organization_id,person_id) REFERENCES university_people(organization_id,id)
);
CREATE INDEX IF NOT EXISTS university_inbox_latest ON university_learner_notices(organization_id,person_id,created_at DESC);
CREATE INDEX IF NOT EXISTS university_mail_queue ON university_learner_notices(organization_id,next_attempt_at) WHERE sent_at IS NULL;

DO $$ DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['university_identity_reviewers','university_document_reviews','university_account_recoveries','university_learner_notices'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('DROP POLICY IF EXISTS university_tenant ON %I',t);
    EXECUTE format('CREATE POLICY university_tenant ON %I USING (organization_id = NULLIF(current_setting(''app.current_organization_id'',true),'''')) WITH CHECK (organization_id = NULLIF(current_setting(''app.current_organization_id'',true),''''))',t);
  END LOOP;
END $$;
DROP POLICY IF EXISTS university_doc_review_staff ON university_document_reviews;
CREATE POLICY university_doc_review_staff ON university_document_reviews AS RESTRICTIVE USING (
  EXISTS(SELECT FROM university_documents d WHERE (d.organization_id,d.id)=(university_document_reviews.organization_id,university_document_reviews.document_id)));
DROP POLICY IF EXISTS university_recovery_staff ON university_account_recoveries;
CREATE POLICY university_recovery_staff ON university_account_recoveries AS RESTRICTIVE USING (
  current_setting('app.university_staff_scope',true) IS DISTINCT FROM 'bounded');
DROP POLICY IF EXISTS university_notice_person ON university_learner_notices;
CREATE POLICY university_notice_person ON university_learner_notices AS RESTRICTIVE USING (
  current_setting('app.university_staff_scope',true) IS DISTINCT FROM 'bounded' OR
  EXISTS(SELECT FROM university_people p WHERE (p.organization_id,p.id)=(university_learner_notices.organization_id,university_learner_notices.person_id)));

-- Queue beside the change, including when staff and connector workflows share a writer.
CREATE OR REPLACE FUNCTION university_queue_learner_notice() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='university_applications' THEN
    IF NEW.status<>OLD.status AND NEW.status IN ('ASSESSED','REJECTED','OFFERED','MATRICULATED','DECLINED') THEN
      INSERT INTO university_learner_notices(organization_id,person_id,kind,source_key,message_en,message_ur)
      VALUES(NEW.organization_id, NEW.person_id, 'ADMISSION',NEW.id||':'||NEW.status||':'||clock_timestamp()::text,
        'Your application status changed. Review the decision in My applications.',
        'آپ کی درخواست کی حالت تبدیل ہوئی ہے۔ فیصلہ میری درخواستیں میں دیکھیں۔');
    END IF;
  ELSIF TG_TABLE_NAME='university_grades' THEN
    IF NEW.status='PUBLISHED' AND OLD.status<>'PUBLISHED' THEN
      INSERT INTO university_learner_notices(organization_id,person_id,kind,source_key,message_en,message_ur)
      SELECT NEW.organization_id,e.person_id,'RESULT',NEW.id,'A result is available in Published results and appeals.',
        'آپ کا نتیجہ جاری ہو گیا ہے۔ نتائج اور اپیلیں میں دیکھیں۔'
      FROM university_enrollments e WHERE (e.organization_id,e.id)=(NEW.organization_id,NEW.enrollment_id) ON CONFLICT DO NOTHING;
    END IF;
  ELSIF TG_TABLE_NAME='university_sections' THEN
    IF (NEW.weekday,NEW.start_minute,NEW.end_minute,NEW.room) IS DISTINCT FROM (OLD.weekday,OLD.start_minute,OLD.end_minute,OLD.room) THEN
      INSERT INTO university_learner_notices(organization_id,person_id,kind,source_key,message_en,message_ur)
      SELECT NEW.organization_id,e.person_id,'TIMETABLE',NEW.id||':'||clock_timestamp()::text,
        'A class time or room changed. Check your timetable.', 'کلاس کے وقت یا کمرے میں تبدیلی ہوئی ہے۔ اپنا ٹائم ٹیبل دیکھیں۔'
      FROM university_enrollments e WHERE (e.organization_id,e.section_id)=(NEW.organization_id,NEW.id) AND e.status='ENROLLED';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER university_admission_notice AFTER UPDATE OF status ON university_applications FOR EACH ROW EXECUTE FUNCTION university_queue_learner_notice();
CREATE OR REPLACE TRIGGER university_result_notice AFTER UPDATE OF status ON university_grades FOR EACH ROW EXECUTE FUNCTION university_queue_learner_notice();
CREATE OR REPLACE TRIGGER university_schedule_notice AFTER UPDATE OF weekday,start_minute,end_minute,room ON university_sections FOR EACH ROW EXECUTE FUNCTION university_queue_learner_notice();
COMMIT;
