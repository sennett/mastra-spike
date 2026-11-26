# Integration tests

Shell scripts that drive the Job Executor end to end through its HTTP routes and the chat agent,
against a running dev server, Postgres and the real Groq models. They are the starting point for BDD tests.

The chat-driven scripts use `lib.sh`, which checks every chat turn gets a reply: text, or a
question the agent is waiting on (a suspended tool call). A turn with neither fails, and a script
only answers a question the agent actually asked. They also check which tools were called and the
resulting job states and the connectors' state (jobs have no progress of their own: what a job did
is read from the inbox and Drive digest), then print `PASS` or `FAIL` and exit non-zero on failure. `drive-job.sh`
drives a job through the HTTP routes and asserts every interrupt happened and both of the user's
answers were applied.

Each script starts by setting up **the smallest inbox and the shortest tool sleep that still prove
its point**, with the reasons in a comment at the top of the script. Tokens grow with the number of
emails, not with time, so a test that only needs a job to stay active uses one email and a long
sleep. At the end, `run.sh` restores the manual defaults (10 emails, 20s per tool call).

## Running

```shell
nvm use
npm run db:up && npm run db:migrate
npm run dev                      # in another terminal, under bgproc as `mastra-spike` (restart-test.sh uses it); needs GROQ_API_KEY
npm run test:integration         # all scripts; exits non-zero if any fail
npm run test:integration:quick   # the chat-driven scripts only (skips drive-job.sh and restart-test.sh)
bash integration-tests/run.sh overlap-test.sh   # one script
```

`run.sh` checks the server is up and cancels any jobs left active before each script, because a
leftover job would hold the next job for overlapping with it. To use a different inbox or sleep
by hand: `curl -X POST localhost:4111/connectors/reset -H 'content-type: application/json'
-d '{"emails":["msg-001","msg-009"],"latencyMs":0}'` (`"emails":"all"` for all 18; `{}` for the
defaults).

They use the Groq free-tier token budget (8,000 tokens per minute per model), so run them when
you change executor or agent behaviour, not on every edit. The unit tests (`npm test`) cover the
domain rules quickly and offline.

## Scripts

| Script | What it covers | Pass looks like |
|---|---|---|
| `drive-job.sh` | A full inbox job via the HTTP routes: external pause after 1 email, clarification on `msg-009` (keep), Gmail revoked after 2 (permission interrupt, then grant and resume), clarification on `msg-017` (archive). 4 emails, no tool sleep | `PASS`: completed, all four interrupts, `msg-009` kept and `msg-017` archived as answered |
| `chat-control-test.sh` | Start a job via chat, pause it via chat, resume via the API, cancel via chat. 4 emails with no decisions, 3s tool sleep | `PASS`: the right tool each turn, cancelled with emails still to do, and none processed in the 10s after |
| `overlap-test.sh` | A similar job worded differently: `create_job` asks what to do; answering `abort` drops it; a second try answered `run-both` starts it. 1 email, 60s tool sleep | `PASS` |
| `overlap-choices-test.sh` | The three overlap answers through chat: `abort`, `replace`, `run-both`. 1 email, 60s tool sleep | `PASS`, with the job states checked after each answer |
| `restart-test.sh` | Restarts the dev server (touches the entry file, so the watcher restarts the process) while a job is mid-run, and again while another waits on a clarification. 3 emails with a 5s sleep, then 1 email that needs a decision | `PASS`: the interrupted job is recovered and completes with no email handled twice; the paused job is still paused after the restart and completes once answered; the chat thread's messages are still there |
| `lib.sh` | Shared helpers: `chat`, `answer` (resumes the waiting run with `{ choice }` via `/api/agents/agent/resume-stream`), `expect_question`, `expect_tool`, `expect_state` | |
| `watch-job.sh` | Helper, not a test: `bash watch-job.sh <jobId>` prints a job's state and latest event until it stops running | |

The checks are on behaviour (tools called, questions asked, job states), not wording, because the
model's wording and timing vary between runs.
