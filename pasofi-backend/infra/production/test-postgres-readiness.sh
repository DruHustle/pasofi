#!/usr/bin/env bash
# Disposable real-PostgreSQL check for the production initialization gate.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
container_id=''
cleanup() {
  result=$?
  if [ "$result" -ne 0 ] && [ -n "$container_id" ]; then docker logs --tail 25 "$container_id" >&2 2>/dev/null || true; fi
  if [ -n "$container_id" ]; then docker rm -f "$container_id" >/dev/null 2>&1 || true; fi
  exit "$result"
}
trap cleanup EXIT
container_id=$(docker run -d --network none -e POSTGRES_USER=pasofi_bootstrap -e POSTGRES_PASSWORD=disposable_readiness_only -e POSTGRES_DB=postgres \
  --mount "type=bind,source=$here/postgres-ready.sh,target=/opt/pasofi/postgres-ready.sh,readonly" \
  --mount "type=bind,source=$here/postgres-ready.sql,target=/opt/pasofi/postgres-ready.sql,readonly" \
  postgres:17.11-alpine3.23@sha256:2ad58d61b036d41f2613302e8c0fee03f6fe51e94d68087327ac45d1cebd4b5e)
for attempt in $(seq 1 60); do
  if docker exec "$container_id" pg_isready -h 127.0.0.1 -U pasofi_bootstrap -d postgres >/dev/null 2>&1; then break; fi
  if [ "$attempt" = 60 ]; then echo 'Disposable PostgreSQL failed to start' >&2; exit 1; fi
  sleep 1
done
if docker exec "$container_id" sh /opt/pasofi/postgres-ready.sh; then
  echo 'Uninitialized database incorrectly reported ready' >&2; exit 1
fi
# Synthetic identities only: create the same role and database names as init.sh.
for suffix in identity prepaid_access network notification assistant; do
  docker exec "$container_id" psql -Xq -v ON_ERROR_STOP=1 -U pasofi_bootstrap -d postgres \
    -c "CREATE ROLE pasofi_${suffix}_owner NOLOGIN" \
    -c "CREATE ROLE pasofi_${suffix}_migrate LOGIN" \
    -c "CREATE ROLE pasofi_${suffix}_runtime LOGIN" \
    -c "GRANT pasofi_${suffix}_owner TO pasofi_${suffix}_migrate" \
    -c "CREATE DATABASE pasofi_${suffix} OWNER pasofi_${suffix}_owner" \
    -c "REVOKE ALL ON DATABASE pasofi_${suffix} FROM PUBLIC" \
    -c "GRANT CONNECT ON DATABASE pasofi_${suffix} TO pasofi_${suffix}_migrate, pasofi_${suffix}_runtime"
done
# The final production initialization step revokes PUBLIC on maintenance DBs.
# An interrupted initializer must not become healthy before that step.
if docker exec "$container_id" sh /opt/pasofi/postgres-ready.sh; then
  echo 'Database with incomplete final privileges incorrectly reported ready' >&2; exit 1
fi
docker exec "$container_id" psql -Xq -v ON_ERROR_STOP=1 -U pasofi_bootstrap -d postgres -c 'REVOKE ALL ON DATABASE postgres FROM PUBLIC' -c 'REVOKE ALL ON DATABASE template1 FROM PUBLIC'
docker exec "$container_id" sh /opt/pasofi/postgres-ready.sh
# Even a single missing role or wrongly configured login must fail the gate.
docker exec "$container_id" psql -Xq -v ON_ERROR_STOP=1 -U pasofi_bootstrap -d postgres -c 'REVOKE CONNECT ON DATABASE pasofi_network FROM pasofi_network_runtime' -c 'DROP ROLE pasofi_network_runtime'
if docker exec "$container_id" sh /opt/pasofi/postgres-ready.sh; then
  echo 'Database with missing role incorrectly reported ready' >&2; exit 1
fi
docker exec "$container_id" psql -Xq -v ON_ERROR_STOP=1 -U pasofi_bootstrap -d postgres -c 'CREATE ROLE pasofi_network_runtime NOLOGIN' -c 'GRANT CONNECT ON DATABASE pasofi_network TO pasofi_network_runtime'
if docker exec "$container_id" sh /opt/pasofi/postgres-ready.sh; then
  echo 'Database with invalid login role incorrectly reported ready' >&2; exit 1
fi
docker exec "$container_id" psql -Xq -v ON_ERROR_STOP=1 -U pasofi_bootstrap -d postgres -c 'ALTER ROLE pasofi_network_runtime LOGIN'
docker exec "$container_id" sh /opt/pasofi/postgres-ready.sh
docker exec "$container_id" psql -Xq -v ON_ERROR_STOP=1 -U pasofi_bootstrap -d postgres -c 'REVOKE pasofi_network_owner FROM pasofi_network_migrate'
if docker exec "$container_id" sh /opt/pasofi/postgres-ready.sh; then
  echo 'Database with missing owner membership incorrectly reported ready' >&2; exit 1
fi
docker exec "$container_id" psql -Xq -v ON_ERROR_STOP=1 -U pasofi_bootstrap -d postgres -c 'GRANT pasofi_network_owner TO pasofi_network_migrate' -c 'REVOKE CONNECT ON DATABASE pasofi_network FROM pasofi_network_runtime'
if docker exec "$container_id" sh /opt/pasofi/postgres-ready.sh; then
  echo 'Database with missing connection privilege incorrectly reported ready' >&2; exit 1
fi
docker exec "$container_id" psql -Xq -v ON_ERROR_STOP=1 -U pasofi_bootstrap -d postgres -c 'GRANT CONNECT ON DATABASE pasofi_network TO pasofi_network_runtime'
docker exec "$container_id" sh /opt/pasofi/postgres-ready.sh
printf '%s\n' 'Production PostgreSQL readiness passed: incomplete and invalid installations rejected; complete existing-style installation accepted.'
