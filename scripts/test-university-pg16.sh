#!/usr/bin/env bash
# Run the same university fixtures on a disposable PostgreSQL 16 server.
set -euo pipefail
container=$(docker run -d --rm --tmpfs /var/lib/postgresql/data -p 127.0.0.1::5432 \
  -e POSTGRES_USER=university_fixture_owner -e POSTGRES_PASSWORD=fixture-only postgres:16)
trap 'docker stop "$container" >/dev/null' EXIT
for attempt in {1..60}; do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U university_fixture_owner >/dev/null; then break; fi
  sleep 1
done
address=$(docker port "$container" 5432/tcp)
export UNIVERSITY_PG16_FIXTURE_PORT=${address##*:}
mapfile -t suites < <(git grep -l 'universityTestDatabase' -- 'src/**/*.test.ts')
(( ${#suites[@]} > 0 )) || { echo 'No university database fixtures found.' >&2; exit 1; }
node_modules/.bin/vitest run "${suites[@]}"
