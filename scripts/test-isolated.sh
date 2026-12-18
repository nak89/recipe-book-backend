#!/usr/bin/env bash
# Build a temporary PostgreSQL cluster with no TCP listener or hosted credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
tmp=$(mktemp -d /tmp/kp-qa.XXXXXXXX)
trap 'python3 -c "import shutil, sys; shutil.rmtree(sys.argv[1])" "$tmp"' EXIT
export PGHOST="$tmp" PGPORT=55732 PGUSER=postgres PGDATABASE=postgres
unset PGSERVICE PGHOSTADDR PGPASSWORD PGOPTIONS
initdb -D "$tmp/data" -U postgres -A trust --no-locale --encoding=UTF8 >/dev/null
pg_ctl -D "$tmp/data" -o "-k $tmp -p $PGPORT -c listen_addresses=''" -l "$tmp/log" -w start
trap 'pg_ctl -D "$tmp/data" -m fast -w stop && python3 -c "import shutil, sys; shutil.rmtree(sys.argv[1])" "$tmp"' EXIT
psql -X -v ON_ERROR_STOP=1 -c 'CREATE ROLE anon; CREATE ROLE authenticated; CREATE TABLE public._prisma_migrations (id text);'
for sql in prisma/migrations/*/migration.sql; do
  psql -X -v ON_ERROR_STOP=1 -q -f "$sql"
done
env -i PATH="$PATH" HOME="$HOME" TEST_ERASURE_DB=yes \
  DATABASE_URL="postgresql://postgres@localhost:$PGPORT/postgres?host=$tmp" \
  DOTENV_CONFIG_PATH=/dev/null SUPABASE_URL=http://127.0.0.1:54321 \
  SUPABASE_SECRET_KEY=fixture-secret SUPABASE_PUBLISHABLE_KEY=fixture-public \
  SUPABASE_STORAGE_BUCKET=fixture npm run test:security
