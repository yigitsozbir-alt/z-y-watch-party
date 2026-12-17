#!/usr/bin/env bash
# Runs the RLS / permission tests against a THROWAWAY local PostgreSQL (14+).
# It creates a database named zy_rls_test, applies a minimal stand-in for the
# Supabase auth/realtime schemas, the real migration, then the tests.
#
# NEVER point this at your Supabase project: it drops and recreates its database.
#
#   PGHOST=/var/run/postgresql PGPORT=5432 PGUSER=postgres npm run test:db
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
migration="$here/../migrations/20261217150000_zy_init.sql"
db="${ZY_TEST_DB:-zy_rls_test}"
psql_q=(psql -X -q -v ON_ERROR_STOP=1)

"${psql_q[@]}" -d postgres -c "drop database if exists $db with (force)" -c "create database $db"
"${psql_q[@]}" -d "$db" -f "$here/00_supabase_stub.sql" 2>/dev/null
PGOPTIONS="-c client_min_messages=warning" "${psql_q[@]}" -d "$db" -f "$migration"

out="$("${psql_q[@]}" -d "$db" -f "$here/10_rls_tests.sql" 2>&1)" || {
  echo "$out" | sed 's/^psql:[^ ]* //'
  echo "RLS tests FAILED"
  exit 1
}
echo "$out" | grep -E "NOTICE" | sed 's/^psql:[^ ]* //'
passed="$(echo "$out" | grep -c ': OK' || true)"
if [ "$passed" -lt 8 ]; then
  echo "RLS tests FAILED: only $passed of 8 checks reported OK"
  exit 1
fi
echo "RLS tests passed ($passed/8)"
"${psql_q[@]}" -d postgres -c "drop database if exists $db with (force)"
