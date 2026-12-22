-- Run via psql with runtime_role and migrator_role. See docs/operations/pg-trgm-privileges.md.
BEGIN TRANSACTION READ ONLY;
SET LOCAL search_path = pg_catalog, pg_temp;

-- The current preparation target comes first, followed by the other #383 signatures.
WITH expected(function_name) AS (
    VALUES ('similarity_op'),
           ('similarity'),
           ('word_similarity'),
           ('word_similarity_op'),
           ('word_similarity_commutator_op'),
           ('strict_word_similarity'),
           ('strict_word_similarity_op'),
           ('strict_word_similarity_commutator_op')
),
-- An unrelated function of the right name and argument types cannot stand in for a member.
members AS (
    SELECT d.refobjid AS extension_oid, p.oid, p.proname, p.proowner, p.proacl,
           p.pronamespace, n.nspname
      FROM pg_depend d
      JOIN pg_proc p ON p.oid = d.objid
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE d.classid = 'pg_proc'::regclass AND d.refclassid = 'pg_extension'::regclass
       AND d.deptype = 'e' AND p.prokind = 'f'
       AND p.pronargs = 2 AND p.proargtypes[0] = 'text'::regtype AND p.proargtypes[1] = 'text'::regtype
),
checks AS (
    SELECT e.function_name || '(text,text)' AS signature,
           CASE WHEN x.oid IS NULL THEN 'extension_missing'
                WHEN m.oid IS NULL THEN 'member_missing'
                WHEN m.nspname <> 'public' THEN 'outside_public'
                ELSE 'present' END AS status,
           x.extversion AS extension_version,
           x.extnamespace::regnamespace AS extension_schema,
           pg_get_userbyid(x.extowner) AS extension_owner,
           m.nspname AS function_schema,
           pg_get_userbyid(m.proowner) AS function_owner,
           runtime.oid IS NOT NULL AS runtime_role_found,
           migrator.oid IS NOT NULL AS migrator_role_found,
           -- A null proacl means default privileges, including EXECUTE for PUBLIC.
           CASE WHEN m.oid IS NOT NULL THEN EXISTS (
               SELECT FROM aclexplode(coalesce(m.proacl, acldefault('f', m.proowner))) a
                WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
           ) END AS public_execute,
           CASE WHEN m.oid IS NOT NULL AND runtime.oid IS NOT NULL THEN EXISTS (
               SELECT FROM aclexplode(coalesce(m.proacl, acldefault('f', m.proowner))) a
                WHERE a.privilege_type = 'EXECUTE'
                  AND CASE WHEN a.grantee <> 0 THEN pg_has_role(runtime.oid, a.grantee, 'USAGE')
                           ELSE false END
           ) OR runtime.rolsuper END AS runtime_nonpublic_execute,
           has_schema_privilege(runtime.oid, m.pronamespace, 'USAGE') AS runtime_schema_usage,
           has_function_privilege(runtime.oid, m.oid, 'EXECUTE') AS runtime_execute,
           has_schema_privilege(migrator.oid, m.pronamespace, 'USAGE') AS migrator_schema_usage,
           has_function_privilege(migrator.oid, m.oid, 'EXECUTE') AS migrator_execute,
           has_function_privilege(migrator.oid, m.oid, 'EXECUTE WITH GRANT OPTION') AS migrator_grant_option,
           pg_has_role(migrator.oid, m.proowner,
                       CASE WHEN current_setting('server_version_num')::int >= 160000
                            THEN 'SET' ELSE 'MEMBER' END) AS migrator_can_set_role_to_owner
      FROM expected e
      LEFT JOIN pg_extension x ON x.extname = 'pg_trgm'
      LEFT JOIN members m ON m.extension_oid = x.oid AND m.proname::text = e.function_name
      LEFT JOIN pg_roles runtime ON runtime.rolname::text = :'runtime_role'
      LEFT JOIN pg_roles migrator ON migrator.rolname::text = :'migrator_role'
)
SELECT checks.*,
       runtime_schema_usage AND runtime_execute AS runtime_can_call,
       migrator_schema_usage AND migrator_execute AS migrator_can_call,
       migrator_schema_usage AND migrator_grant_option AS migrator_can_grant_now
  FROM checks
 ORDER BY signature <> 'similarity_op(text,text)', signature, function_schema;
COMMIT;
