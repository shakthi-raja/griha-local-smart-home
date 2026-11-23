#!/usr/bin/env bash
# =====================================================================
#  Run the DBMS syllabus demonstration queries (joins, nested queries,
#  aggregates, window functions, views, procedures, triggers,
#  transactions) against the live database.
#
#  Usage:  make db-demo       or       ./scripts/db-demo.sh
# =====================================================================
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# shellcheck disable=SC1091
set -a; source .env; set +a

DB="${MYSQL_DATABASE:-smarthome}"

docker inspect -f '{{.State.Running}}' sh-mysql >/dev/null 2>&1 || {
  echo "ERROR: MySQL container is not running - start the stack with 'make up' first"
  exit 1
}

docker exec -i -e MYSQL_PWD="$MYSQL_ROOT_PASSWORD" sh-mysql \
  mysql --default-character-set=utf8mb4 --table -uroot "$DB" < database/queries/dbms-showcase.sql
