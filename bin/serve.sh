#!/usr/bin/env bash
# nvidia-swarm serve.sh — pitchfork entrypoint + living watchdog supervisor.
# Starts nim-queue (:25189) and nim-validation (:25191), then runs a watchdog
# loop that polls /admin/drift on each service. On drift detection it triggers
# /admin/self-heal; if self-heal reports restart-required, the watchdog kills
# and respawns the affected service so bunfig.toml corrections take effect.
set -euo pipefail
cd "$(dirname "$0")/.."

SWARM_ROOT="$(pwd)"
QUEUE_PORT="${NIM_QUEUE_PORT:-25189}"
VALIDATE_PORT="${NIM_VALIDATION_PORT:-25191}"
WATCHDOG_INTERVAL="${WATCHDOG_INTERVAL_S:-30}"

start_queue() {
  bun bin/nim-queue.ts &
  echo $!
}
start_validate() {
  bun bin/nim-validation-middleware.ts &
  echo $!
}

QUEUE_PID="$(start_queue)"
VAL_PID="$(start_validate)"

echo "[nvidia-swarm] queue pid=$QUEUE_PID on :${QUEUE_PORT}"
echo "[nvidia-swarm] validation pid=$VAL_PID on :${VALIDATE_PORT}"

check_health() {
  local port="$1"
  curl -sf -m 3 "http://127.0.0.1:${port}/health" >/dev/null 2>&1
}

check_drift() {
  local port="$1"
  local body
  body="$(curl -sf -m 3 "http://127.0.0.1:${port}/admin/drift" 2>/dev/null)" || echo '{"drifted":true}'
  echo "$body"
}

trigger_self_heal() {
  local port="$1"
  curl -sf -m 3 -X POST "http://127.0.0.1:${port}/admin/self-heal" >/dev/null 2>&1 || true
}

restart_if_needed() {
  local name="$1" pid_var="$2" port="$3" start_fn="$4"
  local drifted
  drifted="$(check_drift "$port" | grep -o '"drifted":\(true\|false\)' | head -1 | cut -d: -f2 | tr -d '}')"
  if [ "$drifted" = "true" ]; then
    echo "[nvidia-swarm][watchdog] $name drifted — self-healing"
    trigger_self_heal "$port"
    # Give self-heal a moment, then restart to apply bunfig.toml corrections
    kill "$(eval echo \$$pid_var)" 2>/dev/null || true
    wait "$(eval echo \$$pid_var)" 2>/dev/null || true
    local new_pid
    new_pid="$($start_fn)"
    eval "$pid_var=$new_pid"
    echo "[nvidia-swarm][watchdog] $name restarted pid=$new_pid"
  fi
}

# Watchdog loop
while true; do
  sleep "$WATCHDOG_INTERVAL"
  # Ensure services are up; respawn if dead
  if ! kill -0 "$QUEUE_PID" 2>/dev/null || ! check_health "$QUEUE_PORT"; then
    echo "[nvidia-swarm][watchdog] queue dead — respawning"
    QUEUE_PID="$(start_queue)"
  fi
  if ! kill -0 "$VAL_PID" 2>/dev/null || ! check_health "$VALIDATE_PORT"; then
    echo "[nvidia-swarm][watchdog] validation dead — respawning"
    VAL_PID="$(start_validate)"
  fi
  # Drift detection + self-heal
  restart_if_needed "queue" QUEUE_PID "$QUEUE_PORT" start_queue
  restart_if_needed "validation" VAL_PID "$VALIDATE_PORT" start_validate
done
