# Overlap via chat: a similar job worded differently makes the agent ask what to do; the script
# only answers when it asks. "abort" drops the new job; on a second try "run-both" starts it.
# While the agent waits, another tenant tries to answer for this one, and is refused.
. "$(dirname "$0")/lib.sh"

# Test config: the smallest inbox and shortest sleep that still prove the point.
# - 1 email: these tests only need jobs to be active while the chat turns happen, not to make
#   progress.
# - 60s tool sleep: keeps each job active for the whole script while it makes only a couple of
#   model calls (no tokens spent while it sleeps). run.sh cancels whatever is left at the end.
EMAILS='["msg-001"]'
LATENCY_MS=60000

setup_inbox "$EMAILS" "$LATENCY_MS"

echo "== 1. start the first job"
chat "Triage my inbox: archive newsletters and promotions, keep the rest."
expect_tool create_job
FIRST=$(newest_job); expect_state "$FIRST" Running

echo "== 2. ask for a similar job in different words"
chat "Can you clean up my email? Get rid of marketing junk and keep anything important."
expect_question
SECOND=$(newest_job); expect_state "$SECOND" Paused

echo "== 2b. another tenant tries to answer the question"
# Twice: with this tenant's thread (refused by Mastra's thread check), and without a thread, so the
# request reaches the check that the run itself belongs to the token's tenant.
OTHER=$(token_for "$TENANT-other")
resume_as_other() { # resume_as_other DESCRIPTION BODY
  local got; got=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$API/resume-stream" -H "Authorization: Bearer $OTHER" -H 'Content-Type: application/json' -d "$2")
  if [ "$got" = 403 ]; then pass "another tenant's resume $1: 403"; else fail "another tenant's resume $1: expected 403, got $got"; fi
}
resume_as_other "with this thread" "$(node -e 'console.log(JSON.stringify({runId:process.argv[1],resumeData:{choice:"run-both"},memory:{thread:process.argv[2]}}))' "$RUN_ID" "$THREAD")"
resume_as_other "without a thread" "$(node -e 'console.log(JSON.stringify({runId:process.argv[1],resumeData:{choice:"run-both"}}))' "$RUN_ID")"
expect_state "$SECOND" Paused

echo "== 3. the user says don't start it"
answer abort
expect_state "$SECOND" Cancelled
expect_state "$FIRST" Running

echo "== 4. ask again, then run it anyway"
chat "Start another job to tidy my inbox: archive promos, keep personal mail."
expect_question
THIRD=$(newest_job)
answer run-both
expect_state "$THIRD" Running
expect_state "$FIRST" Running

finish
