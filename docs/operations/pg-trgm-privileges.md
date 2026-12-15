# Check pg_trgm privileges for #383

Use an approved read-only connection to the target database. Supply the exact role names used by the application and migration process, without SQL identifier quotes. The observer can be a different role. Use your existing connection configuration and keep credentials out of the command and any shared results.

```sh
psql -X -v ON_ERROR_STOP=1 -P null=unknown -x \
  -v runtime_role="${RUNTIME_ROLE:?}" -v migrator_role="${MIGRATOR_ROLE:?}" \
  -f scripts/reports/pg-trgm-privileges.sql
```

The first row covers `public.similarity_op(text,text)`, the current target of `prisma/prepare-extensions.sql` and `prisma/prepare-runtime-role.ts`. The other seven signatures provide historical context for #383. Their inclusion does not imply they need grants.

- Require both `*_role_found` flags and `status = present` before interpreting the current target. Investigate `extension_missing`, `member_missing` or `outside_public` separately. The report measures actual extension members in their own schemas and ignores unrelated namesakes. Unknown privileges are inconclusive.
- Compare `extension_owner` with each `function_owner`. A trusted extension can have different owners for these objects. Grant authority depends on the individual function.
- `*_can_call` combines schema usage with effective function execution. When `public_execute` is true and `runtime_nonpublic_execute` is false, the runtime relies on PUBLIC for execution. The latter flag checks direct and inherited privileges plus superuser access. A successful call alone cannot prove a migration granted anything.
- `migrator_can_grant_now` requires schema usage and the effective EXECUTE grant option, including ownership rights. `migrator_can_set_role_to_owner` reports the separate option of assuming the function owner's role. It does not establish that the migration assumes that role or that the owner has schema usage.

This read-only catalog check never calls the extension, assumes another role or changes privileges. A successful command means the report ran. **Production verification remains pending** until an authorized operator reviews the target database's results for the actual roles.

## Runtime setup

PostgreSQL can finish a grant with warning `01007` while leaving the function privileges unchanged.
The setup script checks that the function belongs to `pg_trgm` and verifies schema usage and effective
execution for `devfathom_app` independently of PUBLIC. This matters because extension preparation
revokes PUBLIC execution. A successful check can reflect a previous grant.

If the migration connection cannot grant execution, the script can use the configured extension
administrator for that one function. It verifies access again after the transaction commits. Setup
fails if the function is missing, belongs to a different extension, the role cannot use the schema,
or execution still depends on PUBLIC. Inspect the catalog report above before retrying. The local
[disposable server test](../LOCAL_SETUP.md#runtime-role-database-test) covers the warning and fallback.
