# The three overlap choices through chat. Each similar request must make the agent ask; the
# script answers abort, replace, then run-both, and checks the resulting job states.
. "$(dirname "$0")/lib.sh"

# Test config: the smallest inbox and shortest sleep that still prove the point.
# - 1 email: these tests only need jobs to be active while the chat turns happen, not to make
#   progress.
# - 60s tool sleep: keeps each job active for the whole script while it makes only a couple of
#   model calls (no tokens spent while it sleeps). run.sh cancels whatever is left at the end.
EMAILS='["msg-001"]'
LATENCY_MS=60000

setup_inbox "$EMAILS" "$LATENCY_MS"

echo "== 1. first job"
chat "Triage my inbox: archive newsletters and promotions, keep the rest."
expect_tool create_job
FIRST=$(newest_job); expect_state "$FIRST" Running

echo "== 2. similar job, answer abort"
chat "Clean up my email: get rid of marketing junk, keep anything important."
expect_question
HELD=$(newest_job)
answer abort
expect_state "$HELD" Cancelled
expect_state "$FIRST" Running

echo "== 3. similar job, answer replace"
chat "Tidy my inbox: archive promos and notifications, keep personal and work mail."
expect_question
REPLACEMENT=$(newest_job)
answer replace
expect_state "$FIRST" Cancelled
expect_state "$REPLACEMENT" Running

echo "== 4. similar job, answer run-both"
chat "Archive marketing emails in my inbox and keep the rest."
expect_question
BOTH=$(newest_job)
answer run-both
expect_state "$BOTH" Running
expect_state "$REPLACEMENT" Running

finish
