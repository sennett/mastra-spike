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
sleep.

## Tokens and tenants

Every route needs a bearer token. `auth.sh` mints them with `scripts/mint-token.ts`, signed with
`AUTH_JWT_SECRET` from `.env`, which the dev server reads too. Each script acts as a tenant of its
own, `it-<script>` (e.g. `it-overlap-test`), and calls the server through `api` (curl with that
tenant's token, from `lib.sh`). So scripts can't see each other's jobs, inboxes or chat threads, and
the inbox you use by hand (`demo-tenant`) is never touched. `run.sh` first checks the server accepts
our tokens: if it was started with another secret, it says so instead of every script failing.

## Running

```shell
nvm use
npm run db:up && npm run db:migrate
npm run dev                      # in another terminal, under bgproc as `mastra-spike` (restart-test.sh uses it); needs GROQ_API_KEY
npm run test:integration         # all scripts; exits non-zero if any fail
npm run test:integration:quick   # auth-test.sh and the chat-driven scripts (skips drive-job.sh and restart-test.sh)
bash integration-tests/run.sh overlap-test.sh   # one script
```

`run.sh` checks the server is up and cancels any jobs the script's tenant left active, before and
after each script, because a leftover job would hold the next job for overlapping with it. To use a
different inbox or sleep by hand: `curl -X POST localhost:4111/connectors/reset -H "Authorization:
Bearer $(npm run -s token -- demo-tenant --token-only)" -H 'content-type: application/json'
-d '{"emails":["msg-001","msg-009"],"latencyMs":0}'` (`"emails":"all"` for all 18; `{}` for the
defaults).

They use the Groq free-tier token budget (8,000 tokens per minute per model), so run them when
you change executor or agent behaviour, not on every edit. The unit tests (`npm test`) cover the
domain rules quickly and offline.

## Scripts

| Script | What it covers | Pass looks like |
|---|---|---|
| `auth-test.sh` | Every kind of route (jobs, connectors, Mastra's `/api`) answers 401 without a token or with a forged one, and the pages are public; one tenant's connector changes leave another's alone; another tenant can't read or cancel a tenant's job (404, 400); a chat thread belongs to the token's tenant even if the client names another, and the other gets 403. 1 email, 60s tool sleep, one job that is cancelled at once | `PASS` |
| `drive-job.sh` | A full inbox job via the HTTP routes: external pause after 1 email, clarification on `msg-009` (keep), Gmail revoked after 2 (permission interrupt, then grant and resume), clarification on `msg-017` (archive). 4 emails, no tool sleep | `PASS`: completed, all four interrupts, `msg-009` kept and `msg-017` archived as answered |
| `chat-control-test.sh` | Start a job via chat, pause it via chat, resume via the API, cancel via chat. 4 emails with no decisions, 3s tool sleep | `PASS`: the right tool each turn, cancelled with emails still to do, and none processed in the 10s after |
| `overlap-test.sh` | A similar job worded differently: `create_job` asks what to do; answering `abort` drops it; a second try answered `run-both` starts it. 1 email, 60s tool sleep | `PASS` |
| `overlap-choices-test.sh` | The three overlap answers through chat: `abort`, `replace`, `run-both`. 1 email, 60s tool sleep | `PASS`, with the job states checked after each answer |
| `restart-test.sh` | Restarts the dev server (touches the entry file, so the watcher restarts the process) while a job is mid-run, and again while another waits on a clarification. 3 emails with a 5s sleep, then 1 email that needs a decision | `PASS`: the interrupted job is recovered and completes with no email handled twice; the paused job is still paused after the restart and completes once answered; the chat thread's messages are still there |
| `lib.sh` | Shared helpers: `chat`, `answer` (resumes the waiting run with `{ choice }` via `/api/agents/agent/resume-stream`), `expect_question`, `expect_tool`, `expect_state` | |
| `auth.sh` | Shared helpers: `tenant_for` (a script's tenant) and `token_for` (a token for a tenant) | |
| `watch-job.sh` | Helper, not a test: `TENANT=it-<script> bash watch-job.sh <jobId>` prints a job's state and latest event until it stops running | |

The checks are on behaviour (tools called, questions asked, job states), not wording, because the
model's wording and timing vary between runs.
