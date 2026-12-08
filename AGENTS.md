This is NOT the Mastra you know. Its APIs, conventions, and file structure have changed since your training data, so don't write Mastra code from memory.
Before writing code, load the `mastra` skill if it's available, then read the relevant docs in `node_modules/@mastra/<package>/dist/docs/` (start at `SKILL.md`). Follow deprecation notices.

## Workflow: branches and pull requests

- Never commit to `main`. Start every change on its own branch: `feat/…`, `fix/…` or `chore/…`.
- Commit in reviewable steps on the branch.
- **Before opening the PR, verify the branch end to end.** Do this for every change, including refactors and moves that look behaviour-free:
  1. Restart the dev server on the branch: `npx bgproc stop -n mastra-spike`, then `npx bgproc start -n mastra-spike -w 120 -- npm run dev`. A server that was already running doesn't count. Check it answers: `curl -sf -o /dev/null localhost:4111/api/agents`.
  2. Run every suite and get it passing: `npm run typecheck`, `npm run lint:deps`, `npm test`, `npm run test:db` (after `npm run db:up`) and `npm run test:integration` against that server.
  3. If a suite can't run (e.g. Groq is rate-limited), don't open the PR. Tell the user and ask how to proceed.
- Then push and open a pull request with `gh pr create`.
- The PR description says what changed and why, and lists the result of each step above.
- The user reviews and merges. Don't merge your own PR.

## Layout: one folder per domain

Each top-level folder under `src/` is a domain. `index.ts` is its **public interface**: the only module other domains may import.

- `src/interface-multi-chat/`: the chat domain and the server entry (`index.ts`, run with `mastra dev --dir src/interface-multi-chat`).
  - It holds the chat agent (durable), its tools that drive the Job Executor, and the tool-call ledger.
  - The server mounts the other domains' routes and pages.
- `src/job-executor/`: the Job Executor. It's generic and knows nothing about what a job does.
  - `mastra.ts` is its composition root: the job store, the executor, one durable job agent, its tools, and its own Mastra instance.
  - `http/` holds the jobs page and the `/jobs-executor/*` routes.
- `src/connectors/`: the simulated external services (Gmail, Google Drive), their tokens, their agent tools, and the connectors page and `/connectors/*` routes.
- `src/auth/`: bearer tokens and tenants. It holds the server's auth provider and the one place a token is verified (`token.ts`), says where a request's or run's tenant lives (`tenantIdFrom`), and gives the public pages their token handling (`ui.ts`).
- `src/shared/`: infrastructure any domain may use (the database URL). It's not a domain and owns no data.

Dependencies today: chat → job-executor → connectors, chat → connectors (to mount its routes), and every domain → auth. Register an agent (and its workflows and scorers) in the Mastra instance of the domain that runs it. Its tools may come from other domains' interfaces: the job agent, registered in the Job Executor's instance, uses the connectors' tools. For now everything runs in one process (the chat server); later the domains become separate services talking over HTTP.

Dependency rules, checked statically by `npm run lint:deps` (dependency-cruiser, `.dependency-cruiser.cjs`):

- A domain may use another domain only through its public interface, `src/<domain>/index.ts`. Test files may also use its test interface, `src/<domain>/testing.ts`, if it has one.
- Domains may not depend on each other in both directions.
- No import cycles between files, including inside a domain. Type-only imports count.

The server bundler drops side-effect-only imports (`import './x'`), so initialise things through explicit, used references. See `jobExecutor.attach(...)` in `src/job-executor/index.ts`.
Use the `dev` and `build` scripts in `package.json`, not `mastra dev` or `mastra build` directly.

## Auth and tenants

Every request acts for one tenant, taken from its bearer token. A tenant is one person: the token's `sub`.

- **Every route is behind auth.** The chat server sets `server.auth` to `src/auth`'s provider, so Mastra checks the token before every built-in (`/api/*`) and custom route, and answers 401 if it's missing or invalid.
  - **The one open route with an effect: `POST /__restart-active-workflow-runs`, on the dev server only.** Mastra mounts it outside `/api` under `mastra dev`. It restarts every tenant's active workflow runs and recovers their interrupted chat turns. The `mastra dev` CLI calls it without a token after each start, and that call is what recovers chat turns, so it can't be protected. Everything else open is a shell or metadata (Studio, `/health`, `/swagger-ui`, OAuth metadata). `provider.test.ts` pins this list.
  - **Tenant tokens reach only the tenant-scoped built-in routes** (`TENANT_API_ROUTES` in `src/auth/provider.ts`): `/api/memory`, and reading and running agents (list, get, `generate`, `stream`, `resume-stream`). Every other built-in route answers 403. Some don't keep tenants apart: `/api/observability` (traces) and `/api/logs` would show every tenant's data. Others change what every tenant shares: `/api/agents/:id/model` swaps the agent's model for everyone. So Studio's traces, logs, workflows and agent-settings pages don't work with a tenant token. Opening a route to tenants needs a check that its handler reads the resource id and changes nothing shared.
  - If the server sets `apiPrefix`, pass it to `tenantAuthFromEnv({ apiPrefix })`. Mastra on its own protects only `/api/*`, so the provider protects the real prefix.
  - New custom routes are protected by default. Only static pages with no data may set `requiresAuth: false`; they read the token from their URL fragment (`PAGE_AUTH_SCRIPT` from `src/auth`).
  - Each domain's `http/routes.test.ts` checks every route its factory returns refuses a request without a token, so a new route is covered automatically.
- **Tokens are verified only in `src/auth/token.ts`.** HS256, signed with `AUTH_JWT_SECRET`, from our issuer, with `exp` and `sub`. Its tests cover every way a token can be wrong. Mint one locally with `npm run token -- <user>`.
- **Read the tenant with `tenantIdFrom(requestContext)`, never from a request body or a plain request-context key.** Clients can set plain keys (e.g. `tenantId`) through a request body. The tenant lives in the reserved resource-id key, which only the server's auth can set, and which durable runs keep across recovery.
  - Route handlers: `tenantIdFrom(c.get('requestContext'))`. Tools: `tenantIdFrom(ctx.requestContext)`.
  - A run started without a request (a job's run) gets the tenant with `tenantContextEntries(tenantId)`.
- **Below the HTTP edge, pass `tenantId` explicitly.** Domain interfaces and stores take it as their first argument, and every table is keyed by `tenant_id`.

## Data: Postgres, one schema per concern

Local Postgres runs in docker compose: `npm run db:up`, then `npm run db:migrate`. Everything uses `DATABASE_URL` (default `postgres://postgres:postgres@localhost:5432/mastra_spike`).

| Domain | App schema: ours, dbmate migrations in `src/<domain>/persistence/migrations` | Mastra schema: `@mastra/pg` creates and owns it | Traces: `@mastra/pg` |
|---|---|---|---|
| chat | `interface_multi_chat` (tool-call ledger) | `interface_multi_chat_mastra` | `interface_multi_chat_mastra_trace` |
| Job Executor | `job_executor` (jobs, runs, events) | `job_executor_mastra` | `job_executor_mastra_trace` |
| connectors | `connectors` (inbox, digest, tokens, settings) | | |

- **App-level persistence lives in `src/<domain>/persistence/`:** everything that reads or writes the domain's app schema, i.e. all persistence except Mastra's own storage (`@mastra/pg`).
  - `index.ts` is its public export: the rest of the domain imports only this.
  - `istore.ts`: the store interface. `postgres.ts`: the Kysely schema types and the Postgres adapter (the app). `in-memory.ts`: the in-memory adapter for unit tests (data storage, not agent memory). `migrations/`: dbmate migrations.
  - The chat domain is organised per use case instead: `ledger.ts` holds the tool-call ledger's interface and both adapters, and `postgres.ts` only the schema's connection and table types.
  - Enforced by `npm run lint:deps`: only files in a `persistence/` folder may import Kysely or `pg`, the rest of the domain goes through `persistence/index.ts`, and every `.sql` file is in a `persistence/migrations/` folder. `src/shared/persistence` holds the shared Kysely helper, which only persistence folders may use.
  - `npm run db:migrate` runs every `src/*/persistence/migrations` folder, into the schema named after the domain (`-` becomes `_`), so a new domain needs no script change.
- **Application code:** uses Kysely, only inside `src/<domain>/persistence/`. Never write to another domain's schema.
- **New tables and columns:** add a new dbmate migration with `npx dbmate new <name>` in the domain's migrations folder. Don't edit a migration that has been merged.
- **Mastra's schemas:** never migrate these yourself. `PostgresStore` creates and upgrades them on startup.
- **`npm run db:reset`:** throws the whole local database away (container, volume and image), recreates it and migrates. It never drops schemas by hand.
- **The `mastra_spike_test` database:** used only by `npm run test:db`. Test data must never be visible to the running app, which recovers every active job it finds on startup.

## Durable runs and restarts

The chat agent and the job agent are durable (`createDurableAgent`): every run is checkpointed in Postgres.

- **After a restart:**
  - The chat server's Mastra recovers interrupted chat turns (`recovery: 'auto'`).
  - The Job Executor recovers its own jobs in `recoverJobs()`. Its own `jobs` table is the source of truth: only the current run of an active job is ever recovered.
- **Tools must be safe to repeat.** A recovered run can run a tool call again with the same `toolCallId`.
  - Build idempotency keys from the effect, not the call (e.g. `keep:<emailId>` for `process_email`'s digest line), so a repeat by a *new* tool call is a no-op too: after a recovery the model can ask again with a fresh `toolCallId`.
  - Chat tools go through the tool-call ledger (`once()` in `src/interface-multi-chat/persistence/ledger.ts`).
- **Runs belong to jobs.** The Job Executor chooses each run's id and records it (`job_runs`, `jobs.current_run_id`) before starting it.

## Testing

Run `nvm use` first (`.nvmrc` pins Node 24).

- **After any change under `src/`:** run `npm run typecheck && npm run lint:deps && npm test`. The unit tests (vitest) run offline in a second or two.
- **After a change to a store, migration or ledger:** also run `npm run test:db`. It needs `npm run db:up`, and migrates the test database itself.
- **After a change to executor or agent behaviour:** also run `npm run test:integration` against a running dev server (`npm run dev`), or `npm run test:integration:quick` for the chat-driven scripts only. Before opening a PR, the full suite always runs (see Workflow).
  - These call the real Groq models and use the free-tier token budget; the job agent's model allows 200k tokens a day. Don't run them on every edit.
  - See `integration-tests/README.md`.
- **Integration script setup:** use the smallest inbox and shortest tool sleep that still prove the script's point, and say why in a comment at the top of the script.
- **Integration script tenants:** each script acts as its own tenant, `it-<script>`, and calls the server through `api` (curl with that tenant's token, from `lib.sh`). The dev server and the scripts both read `AUTH_JWT_SECRET` from `.env`.

Where tests go:

- **`src/job-executor/executor.{lifecycle,interrupts,overlap,recovery}.test.ts`:** test the **generic** Job Executor against an in-memory `JobStore` and a fake durable agent whose runs the test ends (`src/job-executor/test-support/fakes.ts`). Keep job-type concepts (emails etc.) out of them.
- **`src/job-executor/tools.test.ts`:** the executor's own tools and the job gate.
- **Store contract suites (`src/<domain>/persistence/*.contract.ts`):** run against the in-memory store (`in-memory.test.ts`, `ledger.test.ts`) and the Postgres one (`postgres.db.test.ts`, `ledger.db.test.ts`), so the two can't drift apart. Add new store behaviour to the contract, not to one implementation's tests.
- **`src/connectors/*.test.ts`:** the simulated services and their tools.
- **`src/auth/*.test.ts`:** token verification (every way a token can be wrong) and the provider on a real Mastra server.
- **`src/<domain>/http/routes.test.ts`:** the domain's routes on a real Mastra server behind the auth provider: every route refuses a request without a token, and each request acts for its token's tenant. Use `src/auth/testing.ts` (`authedTestServer`, `expectEveryRouteNeedsAToken`): a domain's `testing.ts` is a test-only interface that only test files may import.
- **`src/interface-multi-chat/tools/job-tools.test.ts`:** the chat's job tools against the Job Executor's interface, mocked with `vi.mock('../../job-executor')`, and the ledger. Tests follow the same dependency rules as the code.
