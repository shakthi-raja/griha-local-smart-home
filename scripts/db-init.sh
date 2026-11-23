#!/usr/bin/env bash
# =====================================================================
#  Apply the MySQL schema, views/triggers/procedures and demo seed data.
#
#  Schema objects are created as root (the app user is still used by the
#  backend at runtime). Re-runnable: 001 drops and recreates everything.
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

for f in database/init/*.sql; do
  echo "==> applying $(basename "$f")"
  docker exec -i -e MYSQL_PWD="$MYSQL_ROOT_PASSWORD" sh-mysql \
    mysql --default-character-set=utf8mb4 -uroot "$DB" < "$f"
done

echo
echo "==> database ready"
docker exec -i -e MYSQL_PWD="$MYSQL_ROOT_PASSWORD" sh-mysql \
  mysql -uroot -N -B "$DB" -e "
    SELECT CONCAT('tables: ', COUNT(*)) FROM information_schema.tables WHERE table_schema = '$DB' AND table_type = 'BASE TABLE';
    SELECT CONCAT('views: ', COUNT(*)) FROM information_schema.views WHERE table_schema = '$DB';
    SELECT CONCAT('triggers: ', COUNT(*)) FROM information_schema.triggers WHERE trigger_schema = '$DB';
    SELECT CONCAT('procedures: ', COUNT(*)) FROM information_schema.routines WHERE routine_schema = '$DB' AND routine_type = 'PROCEDURE';
    SELECT CONCAT('devices: ', COUNT(*)) FROM devices;
    SELECT CONCAT('rules: ', COUNT(*)) FROM automation_rules;
    SELECT CONCAT('actions: ', COUNT(*)) FROM device_actions;
    SELECT CONCAT('events: ', COUNT(*)) FROM events;"
