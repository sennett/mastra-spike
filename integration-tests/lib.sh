# Shared helpers for the chat-driven integration scripts. Source it: . "$(dirname "$0")/lib.sh"
#
# Every chat turn must produce a reply: either text, or a question the agent is waiting on (a
# suspended tool call, e.g. create_job asking about an overlapping job). A turn with neither is a
# failure, and the script only answers a question the agent actually asked.

. "$(dirname "${BASH_SOURCE[0]}")/auth.sh"
API=localhost:4111/api/agents/agent
B=localhost:4111/jobs-executor
C=localhost:4111/connectors
THREAD="${THREAD:-it-$(basename "$0" .sh)-$(date +%s)}"
# This script's tenant and its token (see auth.sh). api: curl with the token.
TENANT="${TENANT:-$(tenant_for "$0")}"
TOKEN=$(token_for "$TENANT") || { echo "could not mint a token for $TENANT" >&2; exit 1; }
api() { curl -H "Authorization: Bearer $TOKEN" "$@"; }
FAILURES=0
LAST=$(mktemp)            # JSON summary of the last turn
RUN_ID=""                 # set when the agent is waiting on a question
QUESTION=""

fail() { echo "   FAIL: $*"; FAILURES=$((FAILURES + 1)); }

# setup_inbox EMAILS_JSON LATENCY_MS: resets the fake inbox to exactly these emails, with this
# sleep on every connector call, and connects Drive (Gmail is connected by default).
# Each script passes the smallest inbox and shortest sleep that still prove its point.
setup_inbox() {
  local out
  out=$(api -s -X POST "$C/reset" -H 'content-type: application/json' -d "{\"emails\":$1,\"latencyMs\":$2}")
  api -s -X POST "$C/drive/grant" >/dev/null
  echo "   setup: inbox $1, tool sleep $2 ms -> $out"
}
pass() { echo "   ok: $*"; }

# Summarises a /generate response or a resume-stream event stream into $LAST:
# { text, finishReason, runId, tools, question, options }
summarise() {
  node -e '
    const raw = require("fs").readFileSync(0, "utf8");
    let out = { text: "", finishReason: "", runId: "", tools: [], question: "", options: [] };
    if (raw.trimStart().startsWith("{")) {
      const j = JSON.parse(raw);
      if (j.error) { out.error = JSON.stringify(j.error).slice(0, 300); }
      out.text = j.text ?? "";
      out.finishReason = j.finishReason ?? "";
      out.runId = j.runId ?? "";
      out.tools = (j.steps ?? []).flatMap((s) => (s.toolCalls ?? []).map((c) => c.toolName ?? c.payload?.toolName));
      const p = j.suspendPayload?.suspendPayload;
      if (p) { out.question = p.question ?? ""; out.options = (p.options ?? []).map((o) => o.label); }
    } else {
      for (const line of raw.split("\n")) {
        if (!line.startsWith("data:")) continue;
        let c; try { c = JSON.parse(line.slice(5)); } catch { continue; }
        if (c.runId) out.runId = c.runId;
        if (c.type === "text-delta") out.text += c.payload?.text ?? "";
        if (c.type === "tool-call") out.tools.push(c.payload?.toolName);
        if (c.type === "error") out.error = JSON.stringify(c.payload).slice(0, 300);
        if (c.type === "tool-call-suspended") {
          out.finishReason = "suspended";
          const p = c.payload?.suspendPayload ?? {};
          out.question = p.question ?? JSON.stringify(p);
          out.options = (p.options ?? []).map((o) => o.label);
        }
        if (c.type === "finish" && out.finishReason !== "suspended") out.finishReason = c.payload?.stepResult?.reason ?? "stop";
      }
    }
    console.log(JSON.stringify(out));
  ' > "$LAST"
}

field() { node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=j[process.argv[2]];console.log(Array.isArray(v)?v.join(","):(v??""))' "$LAST" "$1"; }

# Prints the turn and checks it produced a reply. Sets RUN_ID/QUESTION when the agent asked something.
report_turn() {
  local text finish err
  text=$(field text); finish=$(field finishReason); err=$(field error)
  QUESTION=$(field question); RUN_ID=""
  [ -n "$err" ] && fail "error from the agent: $err"
  if [ "$finish" = suspended ]; then
    RUN_ID=$(field runId)
    echo "   agent asks: $QUESTION"
    echo "   choices: $(field options)"
  fi
  [ -n "$text" ] && echo "   agent: $(echo "$text" | tr '\n' ' ' | cut -c1-400)"
  echo "   tools: $(field tools)"
  if [ -z "$text" ] && [ "$finish" != suspended ]; then fail "the agent replied with nothing (no text and no question)"; fi
}

# chat "message": one user turn on this script's thread.
chat() {
  echo "   user: $1"
  local body
  body=$(node -e 'console.log(JSON.stringify({messages:[{role:"user",content:process.argv[1]}],memory:{thread:process.argv[2]}}))' "$1" "$THREAD")
  api -s -X POST "$API/generate" -H 'Content-Type: application/json' -d "$body" | summarise
  report_turn
}

# expect_question: the last turn must have ended with the agent waiting on a question.
expect_question() {
  if [ -n "$RUN_ID" ]; then pass "the agent asked: ${QUESTION:0:120}"; else fail "expected the agent to ask a question, it didn't"; fi
}

# answer CHOICE: answers the question the agent is waiting on (resumes its run).
answer() {
  echo "   user answers: $1"
  if [ -z "$RUN_ID" ]; then fail "no question is waiting, so there is nothing to answer"; return; fi
  local body
  body=$(node -e 'console.log(JSON.stringify({runId:process.argv[1],resumeData:{choice:process.argv[2]},memory:{thread:process.argv[3]}}))' "$RUN_ID" "$1" "$THREAD")
  api -s -N -X POST "$API/resume-stream" -H 'Content-Type: application/json' -d "$body" | summarise
  report_turn
}

# expect_tool NAME: the last turn called this tool.
expect_tool() {
  if [[ ",$(field tools)," == *",$1,"* ]]; then pass "called $1"; else fail "expected a call to $1, got: $(field tools)"; fi
}

# job_state ID: prints the job's state.
job_state() { api -s "$B/state" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s).jobs.find(x=>x.id===process.argv[1]);console.log(j?j.state:"missing")})' "$1"; }

# expect_state ID STATE
expect_state() {
  local s; s=$(job_state "$1")
  if [ "$s" = "$2" ]; then pass "$1 is $2"; else fail "expected $1 to be $2, it is $s"; fi
}

# handled: how many emails have been handled (archived, or kept in the Drive digest). Jobs have no
# progress of their own; the connectors' state is what the work actually changed.
handled() { api -s "$C/state" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).emails.filter(e=>e.archived||e.kept).length))'; }

# newest_job: id of the most recently created job.
newest_job() { api -s "$B/state" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).jobs[0]?.id??""))'; }

# finish: prints the result and exits non-zero if anything failed.
finish() {
  rm -f "$LAST"
  if [ "$FAILURES" -eq 0 ]; then echo "PASS $(basename "$0")"; exit 0; fi
  echo "FAIL $(basename "$0"): $FAILURES check(s) failed"; exit 1
}
