#!/usr/bin/env bash
# Tests library-update.sh without Docker: a stub `docker` (and `flock`) go in front on PATH.
# Run: bash scripts/deploy/test-library-update.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/library-update.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

FAKE="$WORK/fake"       # state of the fake docker daemon and registry
BIN="$WORK/bin"
mkdir -p "$FAKE" "$BIN" "$WORK/app"
IMG=ghcr.io/occupiedporcupine/library

# Stub docker. State files in $FAKE:
#   tags       lines of "<ref> <id>"
#   registry   the id the registry's :latest points at
#   running    the id the container runs (absent = not running)
#   health.<id> "unhealthy" makes that image fail its health check (default healthy)
#   ups        one line per `compose up -d`, with the image id it started
cat > "$BIN/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
F="$FAKE_DIR"; touch "$F/tags"
get() { awk -v r="$1" '$1==r {print $2}' "$F/tags"; }
set_tag() { { grep -v "^$1 " "$F/tags" || true; echo "$1 $2"; } > "$F/tags.new"; mv "$F/tags.new" "$F/tags"; }
case "$1 $2" in
  "compose pull") [ -f "$F/registry" ] && set_tag "$FAKE_IMAGE:latest" "$(cat "$F/registry")"; exit 0 ;;
  "compose up")
    id="$(get "$FAKE_IMAGE:latest")"; echo "$id" > "$F/running"; echo "$id" >> "$F/ups"; exit 0 ;;
  "compose ps") [ -f "$F/running" ] && echo fakecid; exit 0 ;;
  "image inspect")
    id="$(get "${@: -1}")"; [ -n "$id" ] || exit 1; echo "$id"; exit 0 ;;
  "image prune") exit 0 ;;
  "inspect --format")
    id="$(cat "$F/running")"
    if [ -f "$F/health.$id" ]; then cat "$F/health.$id"; else echo healthy; fi; exit 0 ;;
esac
if [ "$1" = tag ]; then   # the source is a ref, or an image id as the script passes it
  src="$(get "$2")"; set_tag "$3" "${src:-$2}"; exit 0
fi
echo "stub docker: unhandled: $*" >&2; exit 99
STUB
# macOS has no flock; the lock is not what these tests cover.
printf '#!/usr/bin/env bash\nexit 0\n' > "$BIN/flock"
chmod +x "$BIN/docker" "$BIN/flock"

export PATH="$BIN:$PATH" FAKE_DIR="$FAKE" FAKE_IMAGE="$IMG"
export LIBRARY_APP_DIR="$WORK/app" LIBRARY_STATE_DIR="$WORK/state" LIBRARY_LOCK_FILE="$WORK/lock"
export LIBRARY_HEALTH_TIMEOUT=3 LIBRARY_POLL_INTERVAL=1

fails=0
check() { # check <description> <condition...>
  local d="$1"; shift
  if "$@"; then echo "  ok   $d"; else echo "  FAIL $d"; fails=$((fails + 1)); fi
}
ups() { [ -f "$FAKE/ups" ] && wc -l < "$FAKE/ups" | tr -d ' ' || echo 0; }
latest() { awk -v r="$IMG:latest" '$1==r {print $2}' "$FAKE/tags"; }
tagid() { awk -v r="$IMG:$1" '$1==r {print $2}' "$FAKE/tags"; }
run() { set +e; bash "$SCRIPT" >"$WORK/out" 2>"$WORK/err"; RC=$?; set -e; }
said() { grep -q "$1" "$WORK/out" "$WORK/err"; }

echo "baseline: image A is deployed and healthy"
echo "$IMG:latest sha256:A" > "$FAKE/tags"; echo sha256:A > "$FAKE/registry"; echo sha256:A > "$FAKE/running"

echo "1. no change"
run
check "exit 0" test "$RC" -eq 0
check "no restart" test "$(ups)" -eq 0
check "quiet" test ! -s "$WORK/out" -a ! -s "$WORK/err"

echo "2. new healthy image B"
echo sha256:B > "$FAKE/registry"
run
check "exit 0" test "$RC" -eq 0
check "restarted once" test "$(ups)" -eq 1
check "logged deployed" said "deployed sha256:B"
check ":latest is B" test "$(latest)" = sha256:B
check ":previous is A" test "$(tagid previous)" = sha256:A
check "no bad file" test ! -e "$WORK/state/bad-image"

echo "3. new unhealthy image C: rollback"
echo sha256:C > "$FAKE/registry"; echo unhealthy > "$FAKE/health.sha256:C"
run
check "exit non-zero" test "$RC" -ne 0
check "restarted twice (deploy + rollback)" test "$(ups)" -eq 3
check "failure logged to stderr" grep -q "DEPLOY FAILED" "$WORK/err"
check ":latest back to B" test "$(latest)" = sha256:B
check "running B" test "$(cat "$FAKE/running")" = sha256:B
check "bad file holds C" test "$(cat "$WORK/state/bad-image")" = sha256:C

echo "4. next run, registry still serves C: skipped"
run
check "exit 0" test "$RC" -eq 0
check "no restart" test "$(ups)" -eq 3
check "logged skip" said "skipping known-bad image sha256:C"
check ":latest stays B" test "$(latest)" = sha256:B
check "bad file kept" test "$(cat "$WORK/state/bad-image")" = sha256:C

echo "5. new image D is pulled: bad file cleared, deployed"
echo sha256:D > "$FAKE/registry"
run
check "exit 0" test "$RC" -eq 0
check "restarted" test "$(ups)" -eq 4
check "logged deployed" said "deployed sha256:D"
check "bad file cleared" test ! -e "$WORK/state/bad-image"
check ":previous is B" test "$(tagid previous)" = sha256:B

echo
if [ "$fails" -eq 0 ]; then echo "all checks passed"; else echo "$fails check(s) failed"; exit 1; fi
