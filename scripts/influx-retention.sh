#!/usr/bin/env bash
# =====================================================================
#  InfluxDB bucket retention for the smart-home time-series bucket.
#
#  Sets the retention period of $INFLUX_BUCKET to INFLUX_RETENTION_DAYS
#  (default 90) with the `influx` CLI running inside the InfluxDB container.
#  InfluxDB then drops points older than the bucket retention automatically.
#  This is the time-series half of data retention; the relational history is
#  pruned by the backend retentionService (RETENTION_DAYS).
#
#  Idempotent: re-running applies the same retention. Set DRY_RUN=1 to only
#  resolve the bucket and print what would change.
#
#  Usage:
#    ./scripts/influx-retention.sh              # apply INFLUX_RETENTION_DAYS
#    DRY_RUN=1 ./scripts/influx-retention.sh    # preview only
# =====================================================================
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [[ ! -f .env ]]; then
  echo "ERROR: .env not found - run ./scripts/bootstrap.sh first" >&2
  exit 1
fi

# shellcheck disable=SC1091
set -a; source .env; set +a

INFLUX_CONTAINER="${INFLUX_CONTAINER:-sh-influxdb}"
INFLUX_ADMIN_HOST="${INFLUX_ADMIN_HOST:-http://127.0.0.1:8086}"
ORG="${INFLUX_ORG:-smarthome}"
BUCKET="${INFLUX_BUCKET:-smarthome}"
TOKEN="${INFLUX_TOKEN:?INFLUX_TOKEN missing from .env - run ./scripts/bootstrap.sh}"
DAYS="${INFLUX_RETENTION_DAYS:-90}"
DRY_RUN="${DRY_RUN:-0}"

if ! [[ "$DAYS" =~ ^[0-9]+$ ]]; then
  echo "ERROR: INFLUX_RETENTION_DAYS must be a non-negative whole number of days, got '$DAYS'" >&2
  exit 1
fi

running="$(docker inspect -f '{{.State.Running}}' "$INFLUX_CONTAINER" 2>/dev/null || true)"
if [[ "$running" != "true" ]]; then
  echo "ERROR: InfluxDB container '$INFLUX_CONTAINER' is not running - start the stack with 'make up'" >&2
  exit 1
fi

# The token is passed through the environment (not argv) so it does not show up
# in the host process list.
influx_cli() {
  docker exec -e INFLUX_TOKEN="$TOKEN" "$INFLUX_CONTAINER" influx "$@" --host "$INFLUX_ADMIN_HOST"
}

# Resolve the bucket id by exact name. Refuse to guess if the lookup is
# ambiguous or the bucket does not exist (never touch "the first bucket").
if ! bucket_rows="$(influx_cli bucket list --org "$ORG" --name "$BUCKET" --hide-headers)"; then
  echo "ERROR: could not query InfluxDB buckets (is the container healthy? is INFLUX_TOKEN valid?)" >&2
  exit 1
fi
if [[ -z "${bucket_rows//[[:space:]]/}" ]]; then
  echo "ERROR: bucket '$BUCKET' not found in org '$ORG' (is InfluxDB fully initialised?)" >&2
  exit 1
fi
bucket_ids="$(printf '%s\n' "$bucket_rows" | awk '{print $1}' | sort -u)"
id_count="$(printf '%s\n' "$bucket_ids" | grep -c . || true)"
if [[ "$id_count" -ne 1 ]]; then
  echo "ERROR: expected exactly one bucket named '$BUCKET' in org '$ORG', found $id_count:" >&2
  printf '%s\n' "$bucket_rows" >&2
  exit 1
fi
BUCKET_ID="$bucket_ids"

if [[ "$DRY_RUN" == "1" ]]; then
  echo "[dry-run] bucket '$BUCKET' (id $BUCKET_ID, org '$ORG') would get retention ${DAYS}d"
  exit 0
fi

if [[ "$DAYS" -eq 0 ]]; then
  echo "WARNING: INFLUX_RETENTION_DAYS=0 keeps time-series data forever" >&2
fi

influx_cli bucket update --id "$BUCKET_ID" --retention "${DAYS}d" >/dev/null

retention_now="$(influx_cli bucket list --org "$ORG" --id "$BUCKET_ID" --hide-headers | awk '{print $3}')"
if [[ -z "$retention_now" ]]; then
  echo "ERROR: bucket update ran but the retention period could not be verified" >&2
  exit 1
fi
echo "OK: bucket '$BUCKET' ($BUCKET_ID) retention is now '$retention_now' (requested ${DAYS}d)"
