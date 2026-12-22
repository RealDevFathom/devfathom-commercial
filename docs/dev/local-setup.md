# Local setup (summary)

> December 15 source review at `37c360d24`. Confirm environment-specific settings and permissions with the owner.
> Use [the full local setup guide](../LOCAL_SETUP.md) for commands and troubleshooting.

## You need

- Bun **1.4.2** (the version `packageManager` pins; older Bun can't read `bun.lock`)
- Node **22.20 or newer** for tooling
- PostgreSQL 16 (local)
- Git

## Steps

1. **Clone and branch.** Clone `RealDevFathom/devfathom-commercial` and branch off `develop`; see [branching.md](branching.md).
2. **Environment.** Copy `.env.example` to `.env.local` and fill in the variables listed in `LOCAL_SETUP.md` §1: the app database URL, the migration and shadow URLs, the auth and platform secrets, the base domain and the seed settings. Generate secrets locally (`openssl rand -base64 32`). **Never commit `.env.local`, and never paste its values into docs, PRs or chat.**
3. **Databases and roles.** Follow [Create the databases](../LOCAL_SETUP.md#2-create-the-databases). Create the development and shadow databases and a separate application login. Use `DATABASE_URL` for the restricted role with `NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT`. Grant it `CONNECT` and `TEMPORARY` on the development database. Use `MIGRATION_DATABASE_URL` for the owner and `EXTENSION_ADMIN_DATABASE_URL` for extension preparation. Verify the two privilege flags on the runtime connection as shown in the guide.
4. **Install and migrate.**
   ```bash
   bun install --frozen-lockfile
   bun prisma/prepare-extensions.ts
   bunx prisma migrate deploy
   ```
   **Grant runtime access before seeding.** Connect as the migration role and apply the [runtime grants](../LOCAL_SETUP.md#3-install-and-initialize). The application role needs schema `USAGE`, table `SELECT`, `INSERT`, `UPDATE` and `DELETE`, plus sequence `USAGE` and `SELECT`. Apply the matching `ALTER DEFAULT PRIVILEGES` grants as the same owner for future tables and sequences. Use migrations for RLS and composite constraints. Never use `db:push`.
5. **Seed.** `bun run db:seed` (see [migrations-and-seeds.md](migrations-and-seeds.md)).
6. **Run.** Start `bun run dev` and follow [Start the project](../LOCAL_SETUP.md#4-start-the-project). Enrol the platform operator in MFA when prompted.
7. **Check.**
   ```bash
   bun run typecheck && bun run lint && bun run test && bun run build
   ```
   A full typecheck can run out of memory on small machines. Several PRs used `NODE_OPTIONS=--max-old-space-size=12288`.

## Optional integrations

Leave optional providers off unless a test needs them. Use fixtures for local work and obtain approval before invoking a paid service. See [local configuration](../LOCAL_SETUP.md).

## Common problems

See `LOCAL_SETUP.md`, "Common problems": port 3000 in use, Postgres connection failures, a missing Prisma client (`bun run db:generate`), admin login failures.
