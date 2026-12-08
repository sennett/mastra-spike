#!/usr/bin/env bash
# Runs the integration scripts against a running dev server (http://localhost:4111).
#
#   bash integration-tests/run.sh                      # all scripts, in order
#   bash integration-tests/run.sh --quick              # auth-test.sh and the chat-driven ones (skips drive-job.sh, restart-test.sh)
#   bash integration-tests/run.sh overlap-test.sh      # just the named ones
#
# The scripts call the real models (Groq) and use the free-tier token budget. Each sets up the
# smallest inbox and shortest tool sleep that prove its point. Each script acts as a tenant of its
# own (see auth.sh), so the inbox you use by hand is left alone. Exits non-zero if any script fails.
set -u
cd "$(dirname "$0")"
. ./auth.sh
B=localhost:4111/jobs-executor
ALL=(auth-test.sh drive-job.sh chat-control-test.sh overlap-test.sh overlap-choices-test.sh restart-test.sh)
QUICK=(auth-test.sh chat-control-test.sh overlap-test.sh overlap-choices-test.sh)
if [ "${1:-}" = "--quick" ]; then SCRIPTS=("${QUICK[@]}"); else SCRIPTS=("${@:-${ALL[@]}}"); fi

# The server must be up, and must accept our tokens: if it doesn't, it was started with another
# AUTH_JWT_SECRET than .env's, and every script would fail on 401s.
code=$(curl -s -o /dev/null -w '%{http_code}' "$B/state")
if [ "$code" = 000 ]; then
  echo "The dev server is not answering on localhost:4111. Start it first: npm run dev" >&2
  exit 1
fi
TOKEN=$(token_for it-preflight) || { echo "Could not mint a token: is AUTH_JWT_SECRET set in .env?" >&2; exit 1; }
code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "$B/state")
if [ "$code" != 200 ]; then
  echo "The dev server refused a token signed with .env's AUTH_JWT_SECRET (HTTP $code). Restart it so it uses the same secret." >&2
  exit 1
fi

# A job left active by an earlier run would hold the next job for overlapping with it. Each script
# has its own tenant, so this cancels that tenant's leftover jobs.
cancel_active_jobs() {
  local token; token=$(token_for "$(tenant_for "$1")")
  for id in $(curl -s -H "Authorization: Bearer $token" "$B/state" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const j of JSON.parse(s).jobs)if(!["Completed","Failed","Cancelled"].includes(j.state))console.log(j.id)})'); do
    curl -s -X POST -H "Authorization: Bearer $token" "$B/jobs/$id/cancel" >/dev/null && echo "(cancelled leftover job $id of $(tenant_for "$1"))"
  done
}

status=0
for script in "${SCRIPTS[@]}"; do
  echo
  echo "===== $script ($(date +%T))"
  cancel_active_jobs "$script"
  bash "$script" || status=1
  cancel_active_jobs "$script"
done
echo
if [ $status -eq 0 ]; then echo "ALL PASSED"; else echo "SOME FAILED"; fi
exit $status
