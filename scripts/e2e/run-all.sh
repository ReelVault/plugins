#!/usr/bin/env bash
# Runs the E2E suites. The default is hermetic: a fresh temp root per run,
# removed at exit. Pass --keep to reuse /tmp/rv-plugins-e2e (or $E2E_ROOT) and
# keep its data for debugging. See README.md.
set -euo pipefail

cd "$(dirname "$0")/../.."

DEFAULT_ROOT="/tmp/rv-plugins-e2e"
REQUESTED_ROOT="${E2E_ROOT:-}"
FRESH=1
SKIP_BUILD=0
E2E_ROOT=""
REPORTS=""
SUP_PID=""

usage() {
	cat <<'EOF'
usage: run-all.sh [--fresh|--keep] [--skip-build]

  --fresh       (default) run in a new temp dir and delete it afterwards
  --keep        reuse /tmp/rv-plugins-e2e (or $E2E_ROOT) and keep its data
  --skip-build  reuse the existing ../website/dist instead of rebuilding it
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--fresh) FRESH=1 ;;
		--keep) FRESH=0 ;;
		--skip-build) SKIP_BUILD=1 ;;
		-h | --help)
			usage
			exit 0
			;;
		*)
			echo "unknown option: $1" >&2
			usage >&2
			exit 2
			;;
	esac
	shift
done

cleanup() {
	local exit_code=$?
	if [[ -n "$SUP_PID" ]]; then
		kill "$SUP_PID" 2>/dev/null || true
	fi
	if [[ "$FRESH" -eq 1 && -n "$E2E_ROOT" ]]; then
		if [[ -n "${E2E_ARTIFACTS_DIR:-}" && -n "$REPORTS" ]]; then
			mkdir -p "$E2E_ARTIFACTS_DIR"
			cp -R "$REPORTS/." "$E2E_ARTIFACTS_DIR/" 2>/dev/null || true
			if [[ -f "$E2E_ROOT/server.log" ]]; then
				cp "$E2E_ROOT/server.log" "$E2E_ARTIFACTS_DIR/server.log" 2>/dev/null || true
			fi
			if [[ -f "$E2E_ROOT/auth-abuse-server.log" ]]; then
				cp "$E2E_ROOT/auth-abuse-server.log" "$E2E_ARTIFACTS_DIR/auth-abuse-server.log" 2>/dev/null || true
			fi
		fi
		rm -rf "$E2E_ROOT"
	fi
	exit "$exit_code"
}
trap cleanup EXIT

if [[ "$FRESH" -eq 1 ]]; then
	E2E_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/rv-plugins-e2e.XXXXXX")"
	# keys.json is an input, not run state: carry it over so env-less key setup keeps working.
	if [[ -f "$DEFAULT_ROOT/keys.json" ]]; then
		cp "$DEFAULT_ROOT/keys.json" "$E2E_ROOT/keys.json"
	fi
else
	E2E_ROOT="${REQUESTED_ROOT:-$DEFAULT_ROOT}"
fi
export E2E_ROOT
REPORTS="$E2E_ROOT/reports"

mkdir -p "$E2E_ROOT" "$REPORTS"
: > "$REPORTS/summary.jsonl"

if [[ "$FRESH" -eq 1 ]]; then
	echo "E2E root: $E2E_ROOT (fresh, removed at exit)"
else
	echo "E2E root: $E2E_ROOT (kept)"
fi

echo "=== [1/4] Building plugin catalog ==="
# Build the current plugin sources into this run's own temp catalog. The
# committed dist/ is the published catalog and build-catalog never rebuilds an
# already-packaged version there, which would make E2E install a stale zip.
export CATALOG_DIST_DIR="$E2E_ROOT/dist"
export CATALOG_FORCE_REBUILD=1
export E2E_PLUGINS_DIST="$E2E_ROOT/dist/plugins"
bun run build-catalog

if [[ "$SKIP_BUILD" -eq 0 ]]; then
	echo "=== [2/4] Building website (isolated dist) ==="
	(cd ../website && bun run build)
else
	echo "=== [2/4] Skipping website build (--skip-build) ==="
fi

echo "=== [3/4] Starting supervisor (server :4660) ==="
if curl -sf http://localhost:4660/v1/health >/dev/null 2>&1; then
	if [[ "$FRESH" -eq 1 ]]; then
		echo "port 4660 already serves a server (another run?); stop it or use --keep to reuse it" >&2
		exit 1
	fi
	echo "server already healthy — assuming supervisor is running"
else
	bun run scripts/e2e/supervisor.ts &
	SUP_PID=$!
	for _ in $(seq 1 60); do
		curl -sf http://localhost:4660/v1/health >/dev/null 2>&1 && break
		sleep 1
	done
	curl -sf http://localhost:4660/v1/health >/dev/null 2>&1 || { echo "server did not start"; exit 1; }
fi

echo "=== [4/4] Running suites ==="
SUITES=(
	00-bootstrap
	05-web-shell
	10-tmdb
	11-omdb
	12-media-requests
	13-cinemamode
	14-community-markers
	15-trailers
	16-webhooks
	17-bug-reports
	18-api-regressions
	19-auth-abuse
	20-install-abuse
	21-config-abuse
	22-routes-abuse
	23-upgrade-catalog
	30-roles-realtime
	40-restart-persistence
	41-reload-under-load
	50-ui
)

FAILED=()
for suite in "${SUITES[@]}"; do
	echo "--- $suite ---"
	if ! timeout 900 bun run "scripts/e2e/$suite.ts"; then
		FAILED+=("$suite")
	fi
done

echo ""
echo "=== SUMMARY ==="
printf '%-28s %6s %6s %6s\n' "SUITE" "PASS" "FAIL" "SKIP"
TOTAL_PASS=0
TOTAL_FAIL=0
TOTAL_SKIP=0
SUMMARY_TABLE="$(SUMMARY_PATH="$REPORTS/summary.jsonl" bun -e '
const { readFileSync } = require("node:fs");
const lines = readFileSync(process.env.SUMMARY_PATH, "utf8").split(/\r?\n/);
const bySuite = new Map();
for (const [index, raw] of lines.entries()) {
	const line = raw.trim();
	if (!line) continue;
	let entry;
	try {
		entry = JSON.parse(line);
	} catch (error) {
		console.error(`summary.jsonl:${index + 1}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	}
	if (
		typeof entry !== "object" ||
		entry === null ||
		typeof entry.suite !== "string" ||
		!Number.isInteger(entry.passed) ||
		!Number.isInteger(entry.failed) ||
		!Number.isInteger(entry.skipped) ||
		entry.passed < 0 ||
		entry.failed < 0 ||
		entry.skipped < 0
	) {
		console.error(`summary.jsonl:${index + 1}: malformed summary entry`);
		process.exit(1);
	}
	const current = bySuite.get(entry.suite) ?? { passed: 0, failed: 0, skipped: 0 };
	current.passed += entry.passed;
	current.failed += entry.failed;
	current.skipped += entry.skipped;
	bySuite.set(entry.suite, current);
}
for (const [name, counts] of bySuite) process.stdout.write(`${name}\t${counts.passed}\t${counts.failed}\t${counts.skipped}\n`);
')"
while IFS=$'\t' read -r name passed failed skipped; do
	if [[ -z "$name" ]]; then
		continue
	fi
	printf '%-28s %6s %6s %6s\n' "$name" "$passed" "$failed" "$skipped"
	TOTAL_PASS=$((TOTAL_PASS + passed))
	TOTAL_FAIL=$((TOTAL_FAIL + failed))
	TOTAL_SKIP=$((TOTAL_SKIP + skipped))
done <<< "$SUMMARY_TABLE"

echo ""
echo "TOTAL: $TOTAL_PASS pass, $TOTAL_FAIL fail, $TOTAL_SKIP skip"

if [[ ${#FAILED[@]} -gt 0 ]]; then
	echo "CRASHED SUITES: ${FAILED[*]}"
	echo "RESULT: FAILURE"
	exit 1
fi

if [[ "$TOTAL_FAIL" -gt 0 ]]; then
	echo "RESULT: FAILURE"
	exit 1
fi

echo "RESULT: SUCCESS"
