# Jobs survive a server restart. Restarts the dev server mid-job (by touching the entry file: the
# dev watcher restarts the process, like a deploy) and checks:
#   1. a job interrupted mid-run is recovered and completes, without handling any email twice
#   2. a job paused on a clarification is still paused after the restart, and completes once answered
#   3. the chat's thread and messages are still there
. "$(dirname "$0")/lib.sh"

# Test config: the smallest inbox and shortest sleep that still prove the point.
# - Part 1: 3 emails that need no decision, 5s tool sleep: the job is still mid-run (one email done,
#   others to go) when the restart happens, and each email takes long enough to be interrupted.
# - Part 2: 1 email that needs a decision, no sleep: the job pauses on its question straight away.
PART1_EMAILS='["msg-001","msg-002","msg-003"]'
PART1_LATENCY_MS=5000
PART2_EMAILS='["msg-009"]'
PART2_LATENCY_MS=0
ENTRY=src/interface-multi-chat/index.ts

waitfor() { for i in $(seq 1 360); do eval "$1" && return 0; sleep 0.5; done; fail "timed out waiting for: $1"; return 1; }
server_pid() { npx bgproc list 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const p=JSON.parse(s).find(x=>x.name==="mastra-spike");console.log(p?.pid??"")}catch{console.log("")}})'; }
# Restarts the server process and waits until it answers again. The old process is killed without
# a graceful shutdown of the Job Executor, so its run claims lapse after ~15s: recovery must wait.
restart_server() {
  echo ">> restart the server"
  local before; before=$(date +%s)
  touch "$(dirname "$0")/../$ENTRY"
  sleep 4
  waitfor 'curl -sf -o /dev/null "$B/state"' && pass "server is back ($(($(date +%s) - before))s)"
}
job_field() { curl -s "$B/state" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s).jobs.find(x=>x.id===process.argv[1]);const f=process.argv[2].split(".");let v=j;for(const k of f)v=v?.[k];console.log(typeof v==="object"?JSON.stringify(v):v??"")})' "$1" "$2"; }
# The job's how-to, as the chat would pass it.
INSTRUCTIONS='Call next_email for one email at a time. If requiresUserDecision is true, call ask_clarification with subject set to the email id and subject, and follow the answer. Otherwise decide using the task. Record each decision with process_email. When next_email says done, call complete_job with a one-line summary.'
create_job() { node -e 'console.log(JSON.stringify({prompt:process.argv[1],instructions:process.argv[2]}))' "$1" "$INSTRUCTIONS" | curl -s -X POST "$B/jobs" -H 'content-type: application/json' -d @- | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).jobId))'; }

echo "== 0. a chat turn before the restarts"
chat "Hello! Just say hi back in one short sentence."
CHAT_MESSAGES_BEFORE=$(curl -s "localhost:4111/api/memory/threads/$THREAD/messages?agentId=agent" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log((JSON.parse(s).messages??[]).length))')

echo "== 1. a job interrupted mid-run is recovered"
setup_inbox "$PART1_EMAILS" "$PART1_LATENCY_MS"
J1=$(create_job "Triage my inbox: archive newsletters and promotions, keep the rest.")
echo "   job $J1"
waitfor '[ "$(handled)" -ge 1 ]' && pass "one email handled before the restart"
RUN_BEFORE=$(job_field "$J1" currentRunId)
restart_server
waitfor '[ "$(job_state $J1)" = Completed ] || [ "$(job_state $J1)" = Failed ]'
expect_state "$J1" Completed
n=$(handled); if [ "$n" = 3 ]; then pass "all 3 emails handled"; else fail "handled $n of 3 emails"; fi
{ curl -s "$C/state"; echo; curl -s "$B/state"; } | node -e '
  const [inbox, jobs] = require("fs").readFileSync(0, "utf8").trim().split("\n").map(JSON.parse);
  const j = jobs.jobs.find(x => x.id === process.argv[1]);
  const kept = inbox.emails.filter(e => e.kept && !e.archived).length;
  // The run that was interrupted must itself be recovered (same run id), not just replaced.
  const original = j.runs.find(r => r.runId === process.argv[2]);
  const recovered = j.events.some(e => e.type === "recovered") && original && original.recoveries >= 1 && original.status !== "failed";
  const ran = j.runs.map(r => `${r.reason}:${r.status}:recoveries=${r.recoveries}`).join(", ");
  console.log((inbox.digest.length === kept ? "ok" : "FAIL") + "\tone digest line per kept email, none twice (" + inbox.digest.length + " lines, " + kept + " kept)");
  console.log((recovered ? "ok" : "FAIL") + "\tthe interrupted run itself was recovered, and did not fail (runs: " + ran + ")");
' "$J1" "$RUN_BEFORE" | while IFS=$'\t' read -r verdict msg; do echo "$verdict $msg"; done > "$LAST.checks"
while read -r verdict msg; do case "$verdict" in ok) pass "$msg";; FAIL) fail "$msg";; esac; done < "$LAST.checks"; rm -f "$LAST.checks"
echo "   run before the restart: $RUN_BEFORE, runs now: $(job_field "$J1" runs | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).map(r=>r.runId.slice(0,8)+"("+r.reason+")").join(" ")))')"

echo "== 2. a paused job survives the restart and resumes"
setup_inbox "$PART2_EMAILS" "$PART2_LATENCY_MS"
J2=$(create_job "Triage my inbox: archive newsletters, keep the rest.")
echo "   job $J2"
waitfor '[ "$(job_field $J2 interrupt.kind)" = clarification ]' && pass "paused on a clarification"
restart_server
sleep 3
expect_state "$J2" Paused
if [ "$(job_field $J2 interrupt.kind)" = clarification ]; then pass "still waiting on its question"; else fail "lost its question: $(job_field $J2 interrupt)"; fi
curl -s -X POST "$B/jobs/$J2/resume" -H 'content-type: application/json' -d '{"answer":"Keep it, that is my contractor."}' >/dev/null
waitfor '[ "$(job_state $J2)" = Completed ] || [ "$(job_state $J2)" = Failed ]'
expect_state "$J2" Completed
kept=$(curl -s "$C/state" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const e=JSON.parse(s).emails.find(x=>x.id==="msg-009");console.log(e.kept&&!e.archived)})')
if [ "$kept" = true ]; then pass "msg-009 kept, as answered after the restart"; else fail "msg-009 not kept"; fi

echo "== 3. the chat history survived"
AFTER=$(curl -s "localhost:4111/api/memory/threads/$THREAD/messages?agentId=agent" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log((JSON.parse(s).messages??[]).length))')
if [ "$CHAT_MESSAGES_BEFORE" -ge 2 ] && [ "$AFTER" -ge "$CHAT_MESSAGES_BEFORE" ]; then pass "thread $THREAD still has its $AFTER messages"; else fail "thread messages before $CHAT_MESSAGES_BEFORE, after $AFTER"; fi

finish
