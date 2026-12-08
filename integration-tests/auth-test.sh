# Every route needs a token, and a token only reaches its own tenant's data, on the running server.
#   1. without a token (or with a forged one) every kind of route answers 401; the pages are public.
#      A valid token gets 403 on the built-in routes that aren't tenant-scoped (traces, logs)
#   2. one tenant's connector changes leave another tenant's alone
#   3. one tenant can't see, or cancel, another tenant's job
#   4. a chat thread belongs to the token's tenant, whatever the client says, and the other can't read it
# One tenant can't resume another tenant's suspended chat run: overlap-test.sh checks that, since it
# already has a suspended run.
# The unit tests cover every way a token can be wrong (src/auth) and every route without a token
# (src/*/http/routes.test.ts); this checks the real server is wired the same way.
. "$(dirname "$0")/lib.sh"

# Test config: the smallest inbox and shortest sleep that still prove the point.
# - Part 3 needs one job that stays active while the other tenant pokes at it: 1 email and a 60s
#   tool sleep, then the job is cancelled. At most one model step is spent.
EMAILS='["msg-001"]'
LATENCY_MS=60000

OTHER=$(token_for "$TENANT-other")
as_other() { curl -H "Authorization: Bearer $OTHER" "$@"; }
status_of() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
expect_status() { # expect_status CODE DESCRIPTION CURL_ARGS...
  local want="$1" what="$2"; shift 2
  local got; got=$(status_of "$@")
  if [ "$got" = "$want" ]; then pass "$what: $got"; else fail "$what: expected $want, got $got"; fi
}
FORGED=$(node -e 'const b=(o)=>Buffer.from(JSON.stringify(o)).toString("base64url");console.log(b({alg:"HS256",typ:"JWT"})+"."+b({sub:process.argv[1],iss:"mastra-spike",exp:Math.floor(Date.now()/1000)+600})+".forged-signature")' "$TENANT")

echo "== 1. no token, no entry"
for route in "GET $B/state" "GET $B/jobs" "POST $B/jobs" "POST $B/jobs/job-x/cancel" "GET $C/state" "POST $C/reset" "POST $C/gmail/revoke" \
  "GET localhost:4111/api/agents" "POST $API/generate" "GET localhost:4111/api/memory/threads?agentId=agent"; do
  set -- $route
  expect_status 401 "$1 ${2#localhost:4111} without a token" -X "$1" "$2"
done
expect_status 401 "GET /jobs-executor/state with a forged token" -H "Authorization: Bearer $FORGED" "$B/state"
expect_status 200 "GET /jobs-ui (a public page with no data)" localhost:4111/jobs-ui
expect_status 200 "GET /connectors-ui (a public page with no data)" localhost:4111/connectors-ui
expect_status 403 "GET /api/observability/traces with a valid token (every tenant's traces)" -H "Authorization: Bearer $TOKEN" localhost:4111/api/observability/traces
expect_status 403 "GET /api/logs with a valid token (every tenant's logs)" -H "Authorization: Bearer $TOKEN" localhost:4111/api/logs
expect_status 200 "GET /api/agents with a valid token" -H "Authorization: Bearer $TOKEN" localhost:4111/api/agents

echo "== 2. connectors: one tenant's changes leave the other's alone"
setup_inbox "$EMAILS" "$LATENCY_MS"
as_other -s -X POST "$C/reset" -H 'content-type: application/json' -d '{"emails":["msg-001","msg-002"],"latencyMs":0}' >/dev/null
as_other -s -X POST "$C/gmail/revoke" >/dev/null
mine=$(api -s "$C/state" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log([j.tenantId,j.emails.length,j.toolLatencyMs,j.tokens.gmail].join("|"))})')
if [ "$mine" = "$TENANT|1|$LATENCY_MS|true" ]; then pass "$TENANT's inbox and tokens unchanged ($mine)"; else fail "$TENANT's state changed: $mine"; fi

echo "== 3. jobs: one tenant can't see or cancel the other's"
J=$(api -s -X POST "$B/jobs" -H 'content-type: application/json' -d '{"prompt":"Archive newsletters."}' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).jobId??""))')
[ -n "$J" ] && pass "$TENANT created $J" || fail "could not create a job"
expect_status 200 "$TENANT reads its own job" -H "Authorization: Bearer $TOKEN" "$B/jobs/$J"
expect_status 404 "the other tenant reads $J" -H "Authorization: Bearer $OTHER" "$B/jobs/$J"
expect_status 400 "the other tenant cancels $J" -X POST -H "Authorization: Bearer $OTHER" "$B/jobs/$J/cancel"
seen=$(as_other -s "$B/state" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).jobs.some(j=>j.id===process.argv[1])))' "$J")
[ "$seen" = false ] && pass "$J is not in the other tenant's jobs" || fail "$J is in the other tenant's jobs"
s=$(job_state "$J")
[ "$s" != Cancelled ] && [ "$s" != missing ] && pass "$J is still $s" || fail "$J is $s"
api -s -X POST "$B/jobs/$J/cancel" >/dev/null

echo "== 4. chat threads: owned by the token's tenant, and private to it"
# The client claims the other tenant as the thread's owner; the server must use the token's tenant.
owner=$(api -s -X POST "localhost:4111/api/memory/threads?agentId=agent" -H 'content-type: application/json' \
  -d "{\"threadId\":\"$THREAD\",\"title\":\"auth test\",\"resourceId\":\"$TENANT-other\"}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).resourceId??""))')
[ "$owner" = "$TENANT" ] && pass "the thread belongs to $TENANT, not the tenant the client named" || fail "the thread belongs to '$owner'"
expect_status 200 "$TENANT reads its own thread" -H "Authorization: Bearer $TOKEN" "localhost:4111/api/memory/threads/$THREAD/messages?agentId=agent"
expect_status 403 "the other tenant reads it" -H "Authorization: Bearer $OTHER" "localhost:4111/api/memory/threads/$THREAD/messages?agentId=agent"

finish
