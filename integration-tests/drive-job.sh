# Full inbox job through the HTTP routes: an external pause, a clarification answered "keep",
# Gmail revoked mid-job (permission interrupt, then grant and resume), and a clarification
# answered "archive". Asserts every interrupt happened and both answers were applied.
. "$(dirname "$0")/lib.sh"

# Test config: the smallest inbox and shortest sleep that still prove the point.
# - 4 emails: msg-001 (newsletter) and msg-002 (work) give the job progress to pause and revoke
#   against; msg-009 and msg-017 are the two senders that need a user decision.
# - No tool sleep: the script polls every 0.5s and acts on progress, and the model's own steps
#   (1-3s each) leave enough time between emails.
EMAILS='["msg-001","msg-002","msg-009","msg-017"]'
LATENCY_MS=0
PAUSE_AT=1      # emails handled when the script pauses the job from outside
REVOKE_AT=2     # emails handled when the script revokes Gmail

setup_inbox "$EMAILS" "$LATENCY_MS"
# The question a job is waiting on: its subject and text.
job_question() { curl -s $B/state | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const i=JSON.parse(s).jobs.find(x=>x.id===process.argv[1]).interrupt||{};console.log((i.scope||"")+" "+(i.reason||""))})' "$1"; }

# state|handled|pauseRequested|interrupt kind|connector|clarification subject. Handled emails come from
# the connectors' state: jobs have no progress of their own.
st() {
  local job n
  job=$(curl -s $B/state | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s).jobs.find(x=>x.id===process.argv[1]);const i=j.interrupt||{};console.log([j.state,j.pauseRequested,i.kind||"",i.connector||"",(i.scope||"").split(":")[0]].join("|"))})' "$1")
  n=$(handled)
  IFS='|' read -r state preq kind conn scope <<< "$job"
  echo "$state|$n|$preq|$kind|$conn|$scope"
}
# The job's how-to, as the chat would pass it. Asking with the email's id as the subject lets the
# script answer the right question.
INSTRUCTIONS='Call next_email for one email at a time. If requiresUserDecision is true, call ask_clarification with subject set to the email id and subject, and follow the answer. Otherwise archive newsletters, promotions and notifications, and keep the rest. Record each decision with process_email. When next_email says done, call complete_job with a one-line summary.'
J=$(node -e 'console.log(JSON.stringify({prompt:"Triage my inbox: archive newsletters, promotions and notifications; keep anything personal, work-related or needing action.",instructions:process.argv[1]}))' "$INSTRUCTIONS" | curl -s -X POST $B/jobs -H 'content-type: application/json' -d @- | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).jobId))')
echo "JOB $J"; paused=0; revoked=0; last=""
for i in $(seq 1 480); do
  s=$(st $J); [ "$s" != "$last" ] && echo "$(date +%T) $s" && last="$s"
  IFS='|' read state n preq kind conn scope <<< "$s"
  if [ "$state" = Running ] && [ $paused = 0 ] && [ "$n" -ge $PAUSE_AT ]; then echo ">> pause"; curl -s -X POST $B/jobs/$J/pause >/dev/null; paused=1; fi
  if [ "$state" = Running ] && [ $revoked = 0 ] && [ "$n" -ge $REVOKE_AT ]; then echo ">> revoke gmail"; curl -s -X POST $C/gmail/revoke >/dev/null; revoked=1; fi
  if [ "$state" = Paused ]; then
    case "$kind" in
      paused) echo ">> resume after pause"; curl -s -X POST $B/jobs/$J/resume -H 'content-type: application/json' -d '{}' >/dev/null;;
      clarification) q=$(job_question $J)
        if echo "$q" | grep -qiE 'msg-017|invoice overdue|unknown-sender'; then a="Archive it, looks like phishing."; else a="Keep it, that is my contractor."; fi
        echo ">> answer $scope: $a"; curl -s -X POST $B/jobs/$J/resume -H 'content-type: application/json' -d "{\"answer\":\"$a\"}" >/dev/null;;
      permission) echo ">> grant $conn + resume"; curl -s -X POST $C/$conn/grant >/dev/null; curl -s -X POST $B/jobs/$J/resume -H 'content-type: application/json' -d '{}' >/dev/null;;
    esac
  fi
  case "$state" in Completed|Failed) break;; esac
  sleep 0.5
done

# Checks: the job and its interrupts from the Job Executor, the inbox from the connectors.
{ curl -s $B/state; echo; curl -s $C/state; } | node -e '
  const [jobsState, inbox] = require("fs").readFileSync(0, "utf8").trim().split("\n").map(JSON.parse);
  const j = jobsState.jobs.find(y => y.id === process.argv[1]);
  const interrupts = j.events.filter(e => e.type === "interrupt").map(e => e.message);
  const byId = Object.fromEntries(inbox.emails.map(e => [e.id, e]));
  const handledCount = inbox.emails.filter(e => e.archived || e.kept).length;
  const check = (ok, msg) => console.log((ok ? "ok" : "FAIL") + "\t" + msg);
  console.log("result:", (j.result || "").replace(/\n/g, " ").slice(0, 300));
  check(j.state === "Completed", `job completed (${j.state}${j.error ? ": " + j.error : ""})`);
  check(handledCount === inbox.emails.length, `handled every email (${handledCount}/${inbox.emails.length})`);
  check(interrupts.some(m => m.startsWith("paused:")), "paused from outside");
  check(interrupts.some(m => m.startsWith("permission:") && /Gmail/.test(m)), "permission interrupt when Gmail was revoked");
  check(interrupts.filter(m => m.startsWith("clarification:")).length >= 2, "asked the user about both emails that need a decision");
  check(byId["msg-009"]?.kept && !byId["msg-009"]?.archived, "msg-009 kept, as the user answered");
  check(byId["msg-017"]?.archived === true, "msg-017 archived, as the user answered");
  check(inbox.digest.length === inbox.emails.filter(e => e.kept && !e.archived).length, `one digest line per kept email (${inbox.digest.length})`);
  check(j.runs.length >= 1 && j.runs.every(r => r.status !== "running"), `its runs all ended (${j.runs.length} run(s))`);
' "$J" > "$LAST.checks"
while IFS=$'\t' read -r verdict msg; do
  case "$verdict" in ok) pass "$msg";; FAIL) fail "$msg";; *) echo "   $verdict $msg";; esac
done < "$LAST.checks"
rm -f "$LAST.checks"
finish
