This is NOT the Mastra you know. Its APIs, conventions, and file structure have changed since your training data, so don't write Mastra code from memory.
Before writing code, load the `mastra` skill if it's available, then read the relevant docs in `node_modules/@mastra/<package>/dist/docs/` (start at `SKILL.md`). Follow deprecation notices.

Register agents, tools, workflows, and scorers in `src/mastra/index.ts`.
Use the `dev` and `build` scripts in `package.json`, not `mastra dev` or `mastra build` directly.

## Testing

Run `nvm use` first (`.nvmrc` pins Node 24).

- After any change under `src/jobs` or `src/mastra`, run `npm run typecheck && npm test`. The unit tests (vitest) run offline in under a second; keep them passing.
- When you change executor or agent behaviour, also run `npm run test:integration` (or `npm run test:integration:quick` for the chat-driven scripts only) against a running dev server (`npm run dev`). These scripts call the real Groq models and use the free-tier token budget (the job agent's model allows 200k tokens a day), so don't run them on every edit. See `integration-tests/README.md`.
- In integration scripts, set up the smallest inbox and shortest tool sleep that still prove the script's point, and say why in a comment at the top of the script.

Where tests go:

- `src/jobs/executor.{lifecycle,interrupts,overlap}.test.ts` test the **generic** Jobs Executor: job lifecycle, interrupts and clarifications, overlap detection and resolution. Use the fakes in `src/jobs/test-support/fakes.ts` (fake `Mastra`, fake agents whose runs the test ends, generic `read_store`/`write_store` tools). Keep email concepts out of these suites; the job agent will later run other job types.
- `src/jobs/inbox-triage.work-queue.test.ts` holds everything specific to the inbox-triage job: emails, totals, processed ids, `queueDrained`, connector tokens, the inbox tools. Keep it separate so it can be extracted, or replaced by a generic "job progress" concept. `src/jobs/inbox-triage.connectors.test.ts` covers the simulated connectors: inbox fixtures and the per-tenant tool sleep.
- `src/mastra/tools/job-tools.test.ts` covers the chat agent's job tools, e.g. `create_job` asking the user itself (by suspending) when a new job overlaps an active one.
- `markWorkDone()` in the fakes is the only place generic tests touch the work queue (it sets `queueDrained`). Change it there when job completion becomes generic.
