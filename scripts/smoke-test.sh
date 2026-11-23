#!/usr/bin/env bash
# =====================================================================
#  End-to-end smoke test for the local stack (Phase 1)
#
#  Verifies: containers up, MQTT auth + round-trip, MySQL, InfluxDB,
#  Grafana and the provisioned InfluxDB datasource.
# =====================================================================
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

PASS=0
FAIL=0
ok()   { PASS=$((PASS + 1)); printf '  \033[32m[ OK ]\033[0m %s\n' "$*"; }
bad()  { FAIL=$((FAIL + 1)); printf '  \033[31m[FAIL]\033[0m %s\n' "$*"; }

[[ -f .env ]] || { echo "No .env found - run ./scripts/bootstrap.sh first"; exit 1; }
# shellcheck disable=SC1091
set -a; source .env; set +a

MQTT_PORT="${MQTT_PORT:-1883}"
MYSQL_PORT="${MYSQL_PORT:-3307}"
INFLUX_PORT="${INFLUX_PORT:-8086}"
GRAFANA_PORT="${GRAFANA_PORT:-3001}"

echo
echo "=== Smart Home smoke test ==="
echo

# ---------------------------------------------------------- 1. containers
echo "1) Containers"
for svc in sh-mosquitto sh-mysql sh-influxdb sh-grafana; do
  state=$(docker inspect -f '{{if .State.Running}}running{{else}}{{.State.Status}}{{end}}' "$svc" 2>/dev/null || echo missing)
  health=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}' "$svc" 2>/dev/null || echo n/a)
  if [[ "$state" == "running" ]]; then
    ok "$svc running (health: ${health:-n/a})"
  else
    bad "$svc not running (state: $state)"
  fi
done
echo

# ------------------------------------------------------------------ 2. MQTT
echo "2) MQTT (Mosquitto)"
payload='{"device_id":"esp32_sensor_01","temperature":28.5,"humidity":65.0,"brightness":120,"occupancy":true,"ts":"2026-01-01T12:00:00+05:30"}'
if docker exec sh-mosquitto mosquitto_pub -h 127.0.0.1 -p 1883 \
     -u "$MQTT_SENSOR_USER" -P "$MQTT_SENSOR_PASSWORD" \
     -t smarthome/room1/sensors/state -r -q 1 -m "$payload" 2>/dev/null; then
  ok "sensor account '$MQTT_SENSOR_USER' can publish a retained snapshot"
else
  bad "publish as '$MQTT_SENSOR_USER' failed (check passwd/ACL)"
fi

got=$(docker exec sh-mosquitto mosquitto_sub -h 127.0.0.1 -p 1883 \
        -u "$MQTT_BACKEND_USER" -P "$MQTT_BACKEND_PASSWORD" \
        -t smarthome/room1/sensors/state -C 1 -W 5 2>/dev/null || true)
if [[ "$got" == *'"temperature":28.5'* ]]; then
  ok "backend account receives the snapshot"
else
  bad "backend did not receive the snapshot (got: ${got:-nothing})"
fi

# remove the retained test message so it does not pollute real data
docker exec sh-mosquitto mosquitto_pub -h 127.0.0.1 -p 1883 \
  -u "$MQTT_BACKEND_USER" -P "$MQTT_BACKEND_PASSWORD" \
  -t smarthome/room1/sensors/state -r -n 2>/dev/null || true

# negative test: a sensor account must NOT be able to publish device commands
denied=$(docker exec -e SP="$MQTT_SENSOR_PASSWORD" -e BK="$MQTT_BACKEND_PASSWORD" \
  sh-mosquitto sh -c '
    mosquitto_sub -h 127.0.0.1 -u backend -P "$BK" -t smarthome/room1/devices/light1/set \
      -C 1 -W 4 >/tmp/acl_probe 2>/dev/null &
    subpid=$!
    sleep 1
    mosquitto_pub -h 127.0.0.1 -u '"$MQTT_SENSOR_USER"' -P "$SP" \
      -t smarthome/room1/devices/light1/set -m "{\"state\":\"ON\"}" -q 1 >/dev/null 2>&1 || true
    wait $subpid 2>/dev/null || true
    cat /tmp/acl_probe 2>/dev/null || true
  ')
if [[ -z "$denied" ]]; then
  ok "ACL blocks sensor account from publishing device commands"
else
  bad "ACL leak: sensor account could publish a device command ($denied)"
fi
echo

# ----------------------------------------------------------------- 3. MySQL
echo "3) MySQL"
if out=$(docker exec sh-mysql mysql -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" \
           -D "$MYSQL_DATABASE" -N -B -e "SELECT VERSION();" 2>/dev/null); then
  ok "login as '$MYSQL_USER' works, server $out, database '$MYSQL_DATABASE'"
else
  bad "MySQL login/query failed"
fi
echo

# -------------------------------------------------------------- 4. InfluxDB
echo "4) InfluxDB"
body=$(curl -s --max-time 5 "http://127.0.0.1:${INFLUX_PORT}/health" || true)
if [[ "$body" == *'"status":"pass"'* ]]; then
  ok "health endpoint = pass"
else
  bad "health endpoint: ${body:-no response}"
fi

code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 \
         -H "Authorization: Token $INFLUX_TOKEN" \
         "http://127.0.0.1:${INFLUX_PORT}/api/v2/buckets?name=$INFLUX_BUCKET" || true)
if [[ "$code" == "200" ]]; then
  ok "admin token can read bucket '$INFLUX_BUCKET'"
else
  bad "bucket API returned HTTP $code"
fi
echo

# ---------------------------------------------------------------- 5. Grafana
echo "5) Grafana"
health=$(curl -s --max-time 5 -u "$GRAFANA_ADMIN_USER:$GRAFANA_ADMIN_PASSWORD" \
           "http://127.0.0.1:${GRAFANA_PORT}/api/health" || true)
if printf '%s' "$health" | grep -qE '"database":[[:space:]]*"ok"'; then
  ok "health = ok"
else
  bad "health: ${health:-no response}"
fi

ds=$(curl -s --max-time 5 -u "$GRAFANA_ADMIN_USER:$GRAFANA_ADMIN_PASSWORD" \
       "http://127.0.0.1:${GRAFANA_PORT}/api/datasources" 2>/dev/null \
     | grep -o '"name":"[^"]*"' | head -1 | cut -d'"' -f4)
if [[ -n "$ds" ]]; then
  ok "provisioned datasource: $ds"
else
  bad "no provisioned datasource (check grafana/provisioning/datasources)"
fi
echo

# ---------------------------------------------------------------- summary
echo "=== URLs ==="
echo "  Grafana      http://localhost:${GRAFANA_PORT}   (user: $GRAFANA_ADMIN_USER, password in .env)"
echo "  InfluxDB     http://localhost:${INFLUX_PORT}"
echo "  MySQL        localhost:${MYSQL_PORT}   (db: $MYSQL_DATABASE, user: $MYSQL_USER)"
echo "  MQTT broker  localhost:${MQTT_PORT}"
echo

if [[ $FAIL -eq 0 ]]; then
  printf '\033[32mAll %d checks passed.\033[0m\n' "$PASS"
  exit 0
else
  printf '\033[31m%d passed, %d failed.\033[0m See: docker compose logs\n' "$PASS" "$FAIL"
  exit 1
fi
