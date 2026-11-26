#!/usr/bin/env bash
# Runs the integration scripts against a running dev server (http://localhost:4111).
#
#   bash integration-tests/run.sh                      # all scripts, in order
#   bash integration-tests/run.sh --quick              # the chat-driven ones only (skips drive-job.sh)
#   bash integration-tests/run.sh overlap-test.sh      # just the named ones
#
# The scripts call the real models (Groq) and use the free-tier token budget. Each sets up the
# smallest inbox and shortest tool sleep that prove its point; at the end the manual defaults
# (10 emails, 20s per tool call) are restored. Exits non-zero if any script fails.
set -u
cd "$(dirname "$0")"
B=localhost:4111/jobs-executor
ALL=(drive-job.sh chat-control-test.sh overlap-test.sh overlap-choices-test.sh restart-test.sh)
QUICK=(chat-control-test.sh overlap-test.sh overlap-choices-test.sh)
if [ "${1:-}" = "--quick" ]; then SCRIPTS=("${QUICK[@]}"); else SCRIPTS=("${@:-${ALL[@]}}"); fi

if ! curl -sf -o /dev/null "$B/state"; then
  echo "The dev server is not answering on localhost:4111. Start it first: npm run dev" >&2
  exit 1
fi

# A job left active by an earlier run would hold the next job for overlapping with it.
cancel_active_jobs() {
  for id in $(curl -s "$B/state" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const j of JSON.parse(s).jobs)if(!["Completed","Failed","Cancelled"].includes(j.state))console.log(j.id)})'); do
    curl -s -X POST "$B/jobs/$id/cancel" >/dev/null && echo "(cancelled leftover job $id)"
  done
}

status=0
for script in "${SCRIPTS[@]}"; do
  echo
  echo "===== $script ($(date +%T))"
  cancel_active_jobs
  bash "$script" || status=1
done
cancel_active_jobs
# Put the manual defaults back, so the connectors aren't left with a test inbox.
curl -s -X POST "localhost:4111/connectors/reset" -H 'content-type: application/json' -d '{}' >/dev/null
echo
if [ $status -eq 0 ]; then echo "ALL PASSED"; else echo "SOME FAILED"; fi
exit $status
