#!/usr/bin/env bash
# Sample commands for the demonstration scenarios.
# Usage: ./scripts/demo.sh <duplicate|temporary|permanent|parallel|crash|burst|retry|status>
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

API="${API:-http://localhost:4000}"

sql() {
  docker compose exec -T postgres psql -U webhook -d webhook -v ON_ERROR_STOP=1 "$@"
}

wait_api() {
  local attempt
  for attempt in $(seq 1 40); do
    if curl -sf "$API/health" >/dev/null; then
      return 0
    fi
    sleep 1
  done
  echo "API is not healthy at $API/health" >&2
  exit 1
}

post() {
  curl -sS -X POST "$API/webhooks" \
    -H 'content-type: application/json' \
    -d "$1"
  echo
}

inflight_where() {
  sql -tAc "SELECT count(*) FROM webhook_events WHERE $1 AND status IN ('pending', 'processing');" | tr -d '[:space:]'
}

wait_terminal_where() {
  local where="$1"
  local timeout="${2:-60}"
  local started=$SECONDS
  while (( SECONDS - started < timeout )); do
    local left
    left="$(inflight_where "$where")"
    if [[ "$left" == "0" ]]; then
      return 0
    fi
    sleep 1
  done
  echo "timed out waiting for events matching: $where" >&2
  sql -c "SELECT event_id, status, attempt_count, locked_by, last_error FROM webhook_events WHERE $where ORDER BY event_id;"
  return 1
}

usage() {
  cat <<'EOF'
Usage: ./scripts/demo.sh <scenario> [arg]

  duplicate   same eventId, 20 times at once, then one different payload
  temporary   fail_then_succeed:2
  permanent   always_fail, then show that retries stopped
  parallel    eight slow:8 events so both workers are busy
  crash       slow:20, docker kill the worker that owns it, show recovery
  burst       500 events
  retry ID    manual retry of a permanently failed event
  status      current counts and any duplicate processed_orders

Operations UI: http://localhost:3000
API:           http://localhost:4000
EOF
}

scenario="${1:-help}"

case "$scenario" in
  help|-h|--help)
    usage
    exit 0
    ;;
esac

wait_api
run_id="$(date +%s)"

case "$scenario" in
  duplicate)
    event="dup_${run_id}"
    body="{\"eventId\":\"${event}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-1001\",\"customerId\":\"CUS-42\",\"simulate\":\"ok\"}}"
    echo "submitting ${event} twenty times in parallel"
    for _ in $(seq 1 20); do
      post "$body" &
    done
    wait
    echo "submitting the same eventId with a different order id"
    post "{\"eventId\":\"${event}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-OTHER\",\"simulate\":\"always_fail\"}}"
    wait_terminal_where "event_id = '${event}'" 30
    sql -c "SELECT event_id, status, payload->'data'->>'orderId' AS stored_order FROM webhook_events WHERE event_id = '${event}';"
    sql -c "SELECT order_id, event_id, processed_at FROM processed_orders WHERE event_id = '${event}';"
    ;;

  temporary)
    event="temp_${run_id}"
    post "{\"eventId\":\"${event}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-TEMP\",\"customerId\":\"CUS-7\",\"simulate\":\"fail_then_succeed:2\"}}"
    wait_terminal_where "event_id = '${event}'" 40
    sql -c "SELECT attempt_number, worker_id, result, error FROM processing_attempts WHERE event_id = '${event}' ORDER BY attempt_number;"
    sql -c "SELECT count(*) AS processed_rows FROM processed_orders WHERE event_id = '${event}';"
    ;;

  permanent)
    event="perm_${run_id}"
    post "{\"eventId\":\"${event}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-PERM\",\"simulate\":\"always_fail\"}}"
    wait_terminal_where "event_id = '${event}'" 60
    sql -c "SELECT status, attempt_count, max_attempts, last_error FROM webhook_events WHERE event_id = '${event}';"
    sql -c "SELECT attempt_number, result, error FROM processing_attempts WHERE event_id = '${event}' ORDER BY attempt_number;"
    sql -c "SELECT count(*) AS processed_rows FROM processed_orders WHERE event_id = '${event}';"
    echo "manual retry: ./scripts/demo.sh retry ${event}"
    ;;

  parallel)
    echo "submitting 8 events of slow:8 (each worker claims at most 4)"
    for i in $(seq 1 8); do
      post "{\"eventId\":\"parallel_${run_id}_${i}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-P${i}\",\"simulate\":\"slow:8\"}}" &
    done
    wait
    echo "watch http://localhost:3000 while they run"
    sleep 2
    sql -c "SELECT event_id, status, locked_by FROM webhook_events WHERE starts_with(event_id, 'parallel_${run_id}_') ORDER BY event_id;"
    wait_terminal_where "starts_with(event_id, 'parallel_${run_id}_')" 40
    sql -c "SELECT worker_id, count(*) FROM processing_attempts WHERE starts_with(event_id, 'parallel_${run_id}_') AND result = 'success' GROUP BY worker_id;"
    ;;

  crash)
    event="crash_${run_id}"
    echo "submitting ${event} slow:20"
    post "{\"eventId\":\"${event}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-CRASH\",\"simulate\":\"slow:20\"}}"
    owner=""
    for _ in $(seq 1 30); do
      owner="$(sql -tAc "SELECT COALESCE(locked_by, '') FROM webhook_events WHERE event_id = '${event}';" | tr -d '[:space:]')"
      if [[ -n "$owner" ]]; then
        break
      fi
      sleep 0.5
    done
    if [[ -z "$owner" ]]; then
      echo "event was not claimed" >&2
      exit 1
    fi
    cid="$(docker compose ps -q "$owner")"
    echo "killing ${owner} (${cid}) with docker kill"
    docker kill "$cid"
    echo "the other worker can claim it after the lease expires (LEASE_SECONDS=12), then runs slow:20 again"
    wait_terminal_where "event_id = '${event}'" 50
    sql -c "SELECT attempt_number, worker_id, result, error FROM processing_attempts WHERE event_id = '${event}' ORDER BY attempt_number;"
    sql -c "SELECT count(*) AS processed_rows FROM processed_orders WHERE event_id = '${event}';"
    echo "starting ${owner} again"
    docker compose start "$owner"
    ;;

  burst)
    echo "submitting 500 events"
    for i in $(seq 1 500); do
      post "{\"eventId\":\"burst_${run_id}_${i}\",\"type\":\"order.created\",\"data\":{\"orderId\":\"ORD-${i}\",\"customerId\":\"CUS-${i}\"}}" >/dev/null &
      if (( i % 25 == 0 )); then
        wait
      fi
    done
    wait
    echo "accepted. waiting for terminal states"
    wait_terminal_where "starts_with(event_id, 'burst_${run_id}_')" 120
    sql -c "SELECT status, count(*) FROM webhook_events WHERE starts_with(event_id, 'burst_${run_id}_') GROUP BY status ORDER BY status;"
    sql -c "SELECT count(*) AS processed_rows FROM processed_orders WHERE starts_with(event_id, 'burst_${run_id}_');"
    sql -c "SELECT event_id, count(*) FROM processed_orders WHERE starts_with(event_id, 'burst_${run_id}_') GROUP BY event_id HAVING count(*) > 1;"
    ;;

  retry)
    event="${2:-}"
    if [[ -z "$event" ]]; then
      echo "usage: ./scripts/demo.sh retry EVENT_ID" >&2
      exit 1
    fi
    curl -sS -X POST "$API/events/${event}/retry" -H 'content-type: application/json'
    echo
    ;;

  status)
    sql -c "SELECT status, count(*) FROM webhook_events GROUP BY status ORDER BY status;"
    sql -c "SELECT event_id, count(*) FROM processed_orders GROUP BY event_id HAVING count(*) > 1;"
    ;;

  *)
    usage
    exit 1
    ;;
esac
