#!/usr/bin/env bash
# Pulls the latest published image and restarts the app if it changed.
# Rolls back to the previous image if the new one does not turn healthy.
# Run by library-update.timer; safe to run by hand. See docs/hosting.md.
set -euo pipefail

APP_DIR="${LIBRARY_APP_DIR:-/opt/library}"
SERVICE="${LIBRARY_SERVICE:-library}"
IMAGE="${LIBRARY_IMAGE:-ghcr.io/occupiedporcupine/library}"
HEALTH_TIMEOUT="${LIBRARY_HEALTH_TIMEOUT:-180}"
POLL_INTERVAL="${LIBRARY_POLL_INTERVAL:-5}"
# Remembers an image that failed its health check, so the timer does not redeploy it every run.
STATE_DIR="${LIBRARY_STATE_DIR:-/var/lib/library-update}"
BAD_FILE="$STATE_DIR/bad-image"

log() { echo "library-update: $*"; }
fail() { echo "library-update: DEPLOY FAILED: $*" >&2; }

cd "$APP_DIR"

# One run at a time (timer vs. manual start).
exec 9>"${LIBRARY_LOCK_FILE:-/run/library-update.lock}"
if ! flock -n 9; then
  log "another update is running, skipping"
  exit 0
fi

# Image ID (sha256:...) that :latest points at, or empty if not pulled yet.
current_id() { docker image inspect --format '{{.Id}}' "$IMAGE:latest" 2>/dev/null || true; }

# Health of the app container: healthy, unhealthy, starting, none, or missing.
health() {
  local cid
  cid="$(docker compose ps -q "$SERVICE" 2>/dev/null || true)"
  [ -n "$cid" ] || { echo missing; return; }
  docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" 2>/dev/null || echo missing
}

wait_healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT)) status
  while [ "$SECONDS" -lt "$deadline" ]; do
    status="$(health)"
    case "$status" in
      healthy) return 0 ;;
      unhealthy) return 1 ;;
    esac
    sleep "$POLL_INTERVAL"
  done
  return 1
}

previous="$(current_id)"
docker compose pull -q
new="$(current_id)"

if [ "$new" = "$previous" ]; then
  exit 0
fi

# The registry's :latest is an image that already failed here: keep running the good one.
if [ -f "$BAD_FILE" ] && [ "$new" = "$(cat "$BAD_FILE")" ]; then
  if docker image inspect "$IMAGE:previous" >/dev/null 2>&1; then
    docker tag "$IMAGE:previous" "$IMAGE:latest"
  fi
  log "skipping known-bad image $new (delete $BAD_FILE and run 'systemctl start library-update' to retry)"
  exit 0
fi

# A different image than the one that failed: forget the old failure before deploying.
rm -f "$BAD_FILE"

# Once :latest moves, the old image would be untagged and pruned. Keep it as :previous.
if [ -n "$previous" ]; then
  docker tag "$previous" "$IMAGE:previous"
fi

log "new image ${new:-none} (was ${previous:-none}), restarting"
docker compose up -d

if wait_healthy; then
  log "deployed $new"
  # Only untagged images are pruned; :latest and :previous stay tagged, so both are kept.
  docker image prune -f >/dev/null 2>&1 || true
  exit 0
fi

fail "$new did not become healthy within ${HEALTH_TIMEOUT}s (status: $(health))"
mkdir -p "$STATE_DIR"
printf '%s\n' "$new" > "$BAD_FILE"
if [ -z "$previous" ]; then
  fail "no previous image to roll back to; check: docker compose logs $SERVICE"
  exit 1
fi
fail "rolling back to $previous"
docker tag "$previous" "$IMAGE:latest"
docker compose up -d
if wait_healthy; then
  fail "rolled back to $previous and it is healthy; $new is bad, fix main and the next good image deploys on its own"
else
  fail "rollback to $previous is not healthy either; check: docker compose logs $SERVICE"
fi
exit 1
