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
PAUSE_AT=1      # processed count at which to pause from outside
REVOKE_AT=2     # processed count at which to revoke Gmail

setup_inbox "$EMAILS" "$LATENCY_MS"
st() { curl -s $B/state | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s).jobs.find(x=>x.id===process.argv[1]);const i=j.interrupt||{};console.log([j.state,j.processed,j.pauseRequested,i.kind||"",i.connector||"",(i.scope||"").split(":")[0]].join("|"))})' "$1"; }
J=$(curl -s -X POST $B/jobs -H 'content-type: application/json' -d '{"prompt":"Triage my inbox: archive newsletters, promotions and notifications; keep anything personal, work-related or needing action."}' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).jobId))')
echo "JOB $J"; paused=0; revoked=0; last=""
for i in $(seq 1 480); do
  s=$(st $J); [ "$s" != "$last" ] && echo "$(date +%T) $s" && last="$s"
  IFS='|' read state n preq kind conn scope <<< "$s"
  if [ "$state" = Running ] && [ $paused = 0 ] && [ "$n" -ge $PAUSE_AT ]; then echo ">> pause"; curl -s -X POST $B/jobs/$J/pause >/dev/null; paused=1; fi
  if [ "$state" = Running ] && [ $revoked = 0 ] && [ "$n" -ge $REVOKE_AT ]; then echo ">> revoke gmail"; curl -s -X POST $B/connectors/gmail/revoke >/dev/null; revoked=1; fi
  if [ "$state" = Paused ]; then
    case "$kind" in
      paused) echo ">> resume after pause"; curl -s -X POST $B/jobs/$J/resume -H 'content-type: application/json' -d '{}' >/dev/null;;
      clarification) if [ "$scope" = msg-017 ]; then a="Archive it, looks like phishing."; else a="Keep it, that is my contractor."; fi
        echo ">> answer $scope: $a"; curl -s -X POST $B/jobs/$J/resume -H 'content-type: application/json' -d "{\"answer\":\"$a\"}" >/dev/null;;
      permission) echo ">> grant $conn + resume"; curl -s -X POST $B/connectors/$conn/grant >/dev/null; curl -s -X POST $B/jobs/$J/resume -H 'content-type: application/json' -d '{}' >/dev/null;;
    esac
  fi
  case "$state" in Completed|Failed) break;; esac
  sleep 0.5
done

# Checks
curl -s $B/state | node -e '
  let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{
    const x = JSON.parse(s); const j = x.jobs.find(y => y.id === process.argv[1]);
    const feed = x.interrupts.filter(i => i.jobId === j.id);
    const archived = Object.fromEntries(x.inbox.emails.map(e => [e.id, e.archived]));
    const check = (ok, msg) => console.log((ok ? "ok" : "FAIL") + "\t" + msg);
    console.log("result:", (j.result || "").replace(/\n/g, " ").slice(0, 300));
    check(j.state === "Completed", `job completed (${j.state}${j.error ? ": " + j.error : ""})`);
    check(j.processed === x.inbox.total, `processed every email (${j.processed}/${x.inbox.total})`);
    check(feed.some(i => i.kind === "paused"), "paused from outside");
    check(feed.some(i => i.kind === "permission" && i.connector === "gmail"), "permission interrupt when Gmail was revoked");
    check(feed.some(i => i.kind === "clarification" && i.scope.startsWith("msg-009")), "asked about msg-009");
    check(feed.some(i => i.kind === "clarification" && i.scope.startsWith("msg-017")), "asked about msg-017");
    check(archived["msg-009"] === false, "msg-009 kept, as the user answered");
    check(archived["msg-017"] === true, "msg-017 archived, as the user answered");
    check(x.digest.length >= 1, `kept emails written to the Drive digest (${x.digest.length} lines)`);
  })' "$J" > "$LAST.checks"
while IFS=$'\t' read -r verdict msg; do
  case "$verdict" in ok) pass "$msg";; FAIL) fail "$msg";; *) echo "   $verdict $msg";; esac
done < "$LAST.checks"
rm -f "$LAST.checks"
finish
