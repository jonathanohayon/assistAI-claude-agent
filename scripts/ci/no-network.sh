#!/usr/bin/env bash
# Runs one command with NO network but loopback (a fresh network namespace),
# as the runner's own user, so no test can reach LiveKit, OpenAI, xAI, Gemini,
# ElevenLabs, Twilio, the web app or anything else, even by mistake:
#
#   bash scripts/ci/no-network.sh <command> [args…]
#
#   - before the command, it checks its own sensor (presence control): the
#     namespace has ONLY the loopback interface, and no route but loopback;
#     anything else and it exits 1 without running the command;
#   - exits with the COMMAND's status. No retry.
# CI only (GitHub's Ubuntu runner: sudo without a password, util-linux).
set -euo pipefail
[ "$#" -gt 0 ] || { echo "no-network.sh: no command" >&2; exit 2; }
uid="$(id -u)"; gid="$(id -g)"
# sudo keeps the job env (-E) except PATH (secure_path), passed back explicitly.
exec sudo -E unshare --net -- env PATH="$PATH" bash -c '
  set -euo pipefail
  ip link set lo up
  links="$(ip -o link show | awk -F": " "{ print \$2 }" | tr "\n" " ")"
  routes="$(ip route show | wc -l)"
  if [ "$links" != "lo " ] || [ "$routes" != "0" ]; then
    echo "no-network: FAIL, the namespace is not isolated (links: $links; routes: $routes)"
    exit 1
  fi
  # Behavioural probe: a TCP connect to a documentation address (192.0.2.1,
  # TEST-NET-1: routes nowhere even outside) must fail at once with ENETUNREACH.
  node -e "
    const s = require(\"node:net\").connect(443, \"192.0.2.1\");
    s.on(\"connect\", () => process.exit(3));
    s.on(\"error\", (e) => process.exit(e.code === \"ENETUNREACH\" ? 0 : 4));
    setTimeout(() => process.exit(5), 3000);
  " || { echo "no-network: FAIL, an outbound connect did not fail with ENETUNREACH (exit $?)"; exit 1; }
  echo "no-network: isolated (only loopback, no route out, outbound connect refused: ENETUNREACH)"
  uid="$1"; gid="$2"; shift 2
  exec setpriv --reuid="$uid" --regid="$gid" --init-groups -- "$@"
' no-network "$uid" "$gid" "$@"
