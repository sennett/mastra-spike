# Start, pause and cancel a job through chat. Each turn must get a reply and call the right tool.
. "$(dirname "$0")/lib.sh"
processed() { curl -s $B/state | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s).jobs.find(x=>x.id===process.argv[1]);console.log(j?j.processed:0)})' "$1"; }
waitfor() { for i in $(seq 1 480); do eval "$1" && return 0; sleep 0.5; done; fail "timed out waiting for: $1"; return 1; }

# Test config: the smallest inbox and shortest sleep that still prove the point.
# - 4 emails, none needing a user decision: a clarification would pause the job by itself and
#   the chat "pause" would then (rightly) be refused. 4 leaves emails unprocessed when the cancel
#   arrives, so "nothing processed after cancel" means something.
# - 3s tool sleep: each chat turn takes a few seconds, and the job must still be running when it
#   ends. Short enough that the 10s quiet window after cancel covers several tool calls.
EMAILS='["msg-001","msg-002","msg-003","msg-005"]'
LATENCY_MS=3000
QUIET_SECONDS=10

setup_inbox "$EMAILS" "$LATENCY_MS"

echo "== 1. start a job"
chat "Start a job to triage my inbox: archive newsletters, promotions and notifications, keep everything else."
expect_tool create_job
J=$(newest_job); expect_state "$J" Running
waitfor '[ "$(processed $J)" -ge 2 ]'

echo "== 2. pause it"
chat "Please pause my inbox job."
expect_tool pause_job
waitfor '[ "$(job_state $J)" = Paused ]' && pass "$J paused"

echo "== 3. resume it via the API"
curl -s -X POST $B/jobs/$J/resume -H 'content-type: application/json' -d '{}' >/dev/null
waitfor '[ "$(processed $J)" -ge 2 ]' && pass "$J carried on after resume"

echo "== 4. cancel it"
chat "Actually, cancel that inbox job, I changed my mind."
expect_tool cancel_job
expect_state "$J" Cancelled
n1=$(processed $J)
if [ "$n1" -lt 4 ]; then pass "cancelled with emails still to do ($n1/4)"; else fail "the job finished before the cancel, so the cancel proves nothing"; fi
sleep $QUIET_SECONDS; n2=$(processed $J)
if [ "$n1" = "$n2" ]; then pass "no emails processed after cancel ($n1)"; else fail "processed went $n1 -> $n2 after cancel"; fi

finish
