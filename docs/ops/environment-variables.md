# Environment variables

> Internal draft for CTO review. Selected names from source snapshot `00ae190570cf`. The infrastructure hold remains in effect. Do not retrieve, change or paste values, even partially, into a review.

## Build and deployment records

| Name | Purpose |
|---|---|
| `IMAGE_TAG`, `IMAGE_TAG_SUFFIX` | Source commit and optional tag suffix in [CodeBuild](../../infra/aws/buildspec.yml). See [image identification](aws-staging.md#identify-the-intended-image). |
| `ECR_REPOSITORY_URI` | Destination repository for the build |
| `NEXT_PUBLIC_APP_URL` | Public base URL compiled into the client bundle. A runtime value alone cannot change that bundle. |

## Database

The [environment stack](../../infra/aws/environment.yaml) assigns credentials by task. A variable name alone cannot identify the privilege level.

| Name | Scope in the template |
|---|---|
| `DATABASE_URL` | The web task uses the application login. The migration task has a separate connection for schema work. |
| `APP_DATABASE_URL` | Migration task input for [runtime role provisioning](../../prisma/prepare-runtime-role.ts). Provisioning success alone does not verify application authentication. |
| `EXTENSION_ADMIN_DATABASE_URL` | Privileged migration task input for database extensions |

## Runtime and integrations

| Names | What to distinguish |
|---|---|
| `AUTH_SECRET`, `AUTH_URL`, `NEXTAUTH_URL`, `AUTH_TRUST_HOST` | Session secret, public authentication URLs and host trust |
| `PLATFORM_BASE_DOMAIN`, `TRUSTED_PROXY_HOPS` | Tenant host routing and proxy interpretation |
| `PLATFORM_ENCRYPTION_KEY`, `CAMERA_CREDENTIAL_KEY` | Separate keys for protected platform and camera data |
| `CRON_SECRET` | Authentication for scheduled work. Its presence does not establish whether jobs run. |
| `STORAGE_ADAPTER`, `S3_UPLOADS_BUCKET` | Storage selection and upload destination |
| `EMAIL_DELIVERY_MODE` | Outbound delivery behavior. Treat the deployed mode as unknown without owner evidence. |
| `AI_PROVIDER`, `AI_PROVIDER_ORDER`, `AI_SECRETS_REGION` | Provider selection and lookup configuration. Template entries alone do not establish enabled providers or spend. |

For local development, consult the [local setup guide](../LOCAL_SETUP.md). Keep local, CI, web and migration settings separate. For a review, report only the affected task, variable name and symptom. See [secrets handling](security-overview.md#5-secrets-handling).
