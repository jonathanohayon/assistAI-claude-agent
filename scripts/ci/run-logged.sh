#!/usr/bin/env bash
# Runs one CI command with its output kept for the log scan (the Actions logs
# of this PUBLIC repo are public):
#
#   bash scripts/ci/run-logged.sh <label> <command> [args…]
#
#   - stdout + stderr go RAW to $CI_LOG_DIR/<label>.log (the runner's disk only,
#     never uploaded), scanned by the job's last step (log-scan.mjs --scan);
#   - the console (the public log) gets the same lines through
#     log-scan.mjs --redact: a hit is replaced by "[REDACTED <kind>]" before
#     it is printed;
#   - exits with the COMMAND's status (never the filter's). No retry.
set -uo pipefail
label="${1:?usage: run-logged.sh <label> <command> [args…]}"
shift
[ "$#" -gt 0 ] || { echo "run-logged.sh: no command" >&2; exit 2; }
case "$label" in *[!A-Za-z0-9._-]*) echo "run-logged.sh: label must be [A-Za-z0-9._-]: $label" >&2; exit 2 ;; esac
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
dir="${CI_LOG_DIR:-${RUNNER_TEMP:-/tmp}/ci-logs}"
mkdir -p "$dir"
log="$dir/$label.log"
echo "› $label: $*" | tee -a "$log" | node "$here/log-scan.mjs" --redact
"$@" 2>&1 | tee -a "$log" | node "$here/log-scan.mjs" --redact
rc="${PIPESTATUS[0]}"
echo "‹ $label: exit $rc" | tee -a "$log"
exit "$rc"
