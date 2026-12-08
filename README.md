# mastra-spike

Welcome to your new [Mastra](https://mastra.ai) project! We're excited to see what you build.

This starter provides you with a general-purpose Mastra agent that can research current information, manage multi-step tasks, work with local files, run approved shell commands, and create recurring schedules.

## Features

- A local `workspace/` for files and command execution (created under `src/interface-multi-chat/public/workspace/` when running `npm run dev`)
- Approval gates for file changes, deletions, and shell commands
- Conversation memory, generated thread titles, and task tracking
- Built-in web search and direct web page fetching
- Every route behind a signed bearer token (JWT); each request acts for the tenant in its token
- Postgres storage (docker compose) for every domain's data, Mastra's memory, run checkpoints and traces
- A bundled Mastra skill that helps coding agents use current Mastra APIs

## Get started

Copy `.env.example` to `.env` and set `GROQ_API_KEY` and `AUTH_JWT_SECRET` (the example says how to generate one). Then start Postgres, create the app schemas, and run:

```shell
npm run db:up        # local Postgres in docker compose
npm run db:migrate   # dbmate migrations for each domain's own schema
npm run dev
```

Every route needs a bearer token, and acts for the tenant the token names (its `sub`: a tenant is one person). Mint one locally:

```shell
npm run token                 # for demo-tenant, the data the app used before auth
npm run token -- alice        # for the tenant "alice"
```

It prints the token and ready-made links: the jobs page (`/jobs-ui#token=…`), the connectors page (`/connectors-ui#token=…`), and [Mastra Studio](https://mastra.ai/docs/studio/overview) (`/?auth_header=Bearer%20…`). The pages read the token from the URL fragment, which never reaches the server. For other calls, send `Authorization: Bearer <token>`.

Open Studio with that link, select **Agent** and try `Triage my inbox: archive newsletters and promotions, keep the rest.` A tenant token can only chat with the agent and use its own memory, so Studio's traces, logs, workflows and agent-settings pages answer 403: they would show every tenant's data or change the agent for everyone. Read traces from Postgres instead.

## Tests

```shell
nvm use
npm run typecheck
npm run lint:deps               # domain dependency rules (dependency-cruiser)
npm test                  # unit tests (vitest), offline and fast
npm run test:db                 # stores against Postgres (a separate test database)
npm run test:integration        # end-to-end scripts; needs `npm run dev` running and GROQ_API_KEY
npm run test:integration:quick  # the chat-driven scripts only
```

See `integration-tests/README.md` for what the integration scripts cover.

## Workspace safety

The local filesystem tools stay inside the `workspace/` directory, which resolves relative to the server's working directory (`src/interface-multi-chat/public/workspace/` during `npm run dev`). Shell commands start in that directory, but `LocalSandbox` does not provide operating-system isolation by default. Review command approvals carefully, and do not expose this template through an unauthenticated public server.

## Storage

Everything is stored in one local Postgres database (`npm run db:up`), with a schema per concern. Each domain's own tables are created by its dbmate migrations (`npm run db:migrate`), while Mastra creates and maintains its own schemas: memory, run checkpoints and traces. `npm run db:reset` throws the local database away and rebuilds it. See `AGENTS.md` for the schema layout.

Jobs, and the chat and job agents' runs, survive server restarts: runs are durable, and the Job Executor recovers its jobs on startup.

## Making it yours

The code is split into domains; the chat and the Job Executor each have their own Mastra instance (see `AGENTS.md`):

- `src/interface-multi-chat/`: the chat agent (`agents/chat-agent.ts`), its tools, and its Mastra instance and storage (`index.ts`, the server entry).
- `src/job-executor/`: the Job Executor, its agents and storage (`mastra.ts`), the jobs page and routes (`http/`), and its public interface (`index.ts`).

- `src/connectors/`: the simulated Gmail and Drive, their tools and the connectors page (`/connectors-ui`).
- `src/auth/`: bearer tokens (verified in one place, `token.ts`) and where a request's tenant lives (`tenantIdFrom`).

## Learn more

To learn more about Mastra, visit our [documentation](https://mastra.ai/docs/). If you're new to AI agents, check out our [course](https://mastra.ai/learn) and [YouTube videos](https://youtube.com/@mastra-ai). You can also join our [Discord](https://discord.gg/mastra-ai) community to get help and share your projects.

## Deploy to the Mastra platform

The [Mastra platform](https://projects.mastra.ai) provides two products for deploying and managing AI applications built with the Mastra framework. Learn more in the [Mastra platform documentation](https://mastra.ai/docs/mastra-platform/overview).
