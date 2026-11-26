This is NOT the Mastra you know. Its APIs, conventions, and file structure have changed since your training data, so don't write Mastra code from memory.
Before writing code, load the `mastra` skill if it's available, then read the relevant docs in `node_modules/@mastra/<package>/dist/docs/` (start at `SKILL.md`). Follow deprecation notices.

## Workflow: branches and pull requests

- Never commit to `main`. Start every change on its own branch: `feat/…`, `fix/…` or `chore/…`.
- Commit in reviewable steps on the branch, then push and open a pull request with `gh pr create`.
- The PR description says what changed and why, and lists the results of `npm run typecheck`, `npm run lint:deps`, `npm test` and `npm run test:integration` (or why one wasn't run).
- The user reviews and merges. Don't merge your own PR.

## Layout: one folder per domain

Each top-level folder under `src/` is a domain, with its own Mastra instance, agents and datastores:

- `src/interface-multi-chat/`: the chat domain. `index.ts` is its Mastra instance and the server entry (`mastra dev --dir src/interface-multi-chat`). It holds the chat agent, the chat datastore (`chat.db`, `chat.duckdb`), and the tools that drive the Job Executor.
- `src/job-executor/`: the Job Executor. `index.ts` is its **public interface**; `mastra.ts` is its own Mastra instance (`inboxTriageAgent`, `overlapAgent`, `job-executor.db`, `job-executor.duckdb`). It also holds the jobs page and `/jobs-executor/*` routes (`http/`), which the chat server mounts.

Register a domain's agents, tools, workflows and scorers in that domain's own Mastra instance. For now both domains run in one process (the chat server); later they become separate services talking over HTTP.

Dependency rules, checked statically by `npm run lint:deps` (dependency-cruiser, `.dependency-cruiser.cjs`):

- A domain may use another domain only through its public interface, `src/<domain>/index.ts`.
- Domains may not depend on each other in both directions. Today chat depends on the Job Executor, never the reverse.
- No import cycles between files, including inside a domain. Type-only imports count.

The server bundler drops side-effect-only imports (`import './x'`), so initialise things through explicit, used references. See `jobExecutor.attach(...)` in `src/job-executor/index.ts`.
Use the `dev` and `build` scripts in `package.json`, not `mastra dev` or `mastra build` directly.

## Testing

Run `nvm use` first (`.nvmrc` pins Node 24).

- After any change under `src/`, run `npm run typecheck && npm run lint:deps && npm test`. The unit tests (vitest) run offline in under a second; keep them passing.
- When you change executor or agent behaviour, also run `npm run test:integration` (or `npm run test:integration:quick` for the chat-driven scripts only) against a running dev server (`npm run dev`). These scripts call the real Groq models and use the free-tier token budget (the job agent's model allows 200k tokens a day), so don't run them on every edit. See `integration-tests/README.md`.
- In integration scripts, set up the smallest inbox and shortest tool sleep that still prove the script's point, and say why in a comment at the top of the script.

Where tests go:

- `src/job-executor/executor.{lifecycle,interrupts,overlap}.test.ts` test the **generic** Jobs Executor: job lifecycle, interrupts and clarifications, overlap detection and resolution. Use the fakes in `src/job-executor/test-support/fakes.ts` (fake `Mastra`, fake agents whose runs the test ends, generic `read_store`/`write_store` tools). Keep email concepts out of these suites; the job agent will later run other job types.
- `src/job-executor/inbox-triage.work-queue.test.ts` holds everything specific to the inbox-triage job: emails, totals, processed ids, `queueDrained`, connector tokens, the inbox tools. Keep it separate so it can be extracted, or replaced by a generic "job progress" concept. `src/job-executor/inbox-triage.connectors.test.ts` covers the simulated connectors: inbox fixtures and the per-tenant tool sleep.
- `src/interface-multi-chat/tools/job-tools.test.ts` covers the chat agent's job tools against the Job Executor's interface, mocked with `vi.mock('../../job-executor')`. For example: `create_job` asking the user itself (by suspending) when a new job overlaps an active one. Tests follow the same dependency rules as the code, so chat tests never import Job Executor internals.
- `markWorkDone()` in the fakes is the only place generic tests touch the work queue (it sets `queueDrained`). Change it there when job completion becomes generic.
