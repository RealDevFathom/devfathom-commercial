# AWS staging

> Internal draft for CTO review. The infrastructure hold remains in effect. This guide describes source snapshot `00ae190570cf`. The [CTO handover](../handover/README.md) records a separate historical review. Neither establishes current account settings or authorizes changes.

## At a glance

The staging design separates image publication, migration and web deployment. To identify a release from existing records, compare the source commit, the published image digest, the migration task result and the web task revision. A successful build alone proves none of the later steps.

| Question | Where to look in the repository |
|---|---|
| Where is the image built? | [Shared stack](../../infra/aws/shared.yaml) defines a build-source bucket, CodeBuild project and ECR repository with immutable tags. [Remote build](../../infra/aws/build-remote.yaml) describes an alternative build region. |
| How does the app run? | [Environment stack](../../infra/aws/environment.yaml) defines ECS on Fargate. The web capacity provider defaults to Spot. The load balancer uses `/api/live`. |
| Where does it store data? | The environment template defines an encrypted, non-public RDS PostgreSQL instance with TLS enforced and an S3 uploads bucket. |
| Where are domain resources defined? | [DNS](../../infra/aws/dns.yaml) and [certificate](../../infra/aws/certificate.yaml) templates describe Route 53 and ACM resources. |

## Identify the intended image

The [build recipe](../../infra/aws/buildspec.yml) requires a full 40-character lowercase hexadecimal source SHA in `IMAGE_TAG`. The published tag uses that SHA alone unless `IMAGE_TAG_SUFFIX` adds a hyphen and suffix. A nonempty suffix contains 1 to 20 lowercase letters or digits.

The [Dockerfile](../../Dockerfile) inlines `NEXT_PUBLIC_APP_URL` at build time. An ECS setting cannot change an already compiled client bundle. Two builds of the same revision for different public URLs can therefore produce different images. The recipe also checks the RDS certificate bundle before adding the [CA layer](../../infra/aws/Dockerfile.rds-ca).

The historical manual build used a source archive. The shared CodeBuild template defines no branch-push or scheduled trigger for that project. External triggers and actual build provenance require separate evidence.

## Interpret the environment template

- `MigrateImageUri` can identify a migration image ahead of the web image. When empty, the migration task uses `ImageUri` if present. Check the recorded task digests separately.
- `MigrationMode` distinguishes migration alone from modes that can also create accounts or data. A migration receipt does not authorize seeding.
- `DesiredCount` and `EnableJobsSchedule` govern different resources. A reported web count of zero does not establish the state of scheduled jobs, the database or billing.
- The email delivery parameter defaults to capture. **TODO(confirm)** Obtain owner evidence of actual email, integration and job settings before treating a system as isolated.

For incident review, see the [staging runbook](runbook.md), [variable reference](environment-variables.md) and [security overview](security-overview.md).
