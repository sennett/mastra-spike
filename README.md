# mastra-spike

Welcome to your new [Mastra](https://mastra.ai) project! We're excited to see what you build.

This starter provides you with a general-purpose Mastra agent that can research current information, manage multi-step tasks, work with local files, run approved shell commands, and create recurring schedules.

## Features

- A local `workspace/` for files and command execution (created under `src/interface-multi-chat/public/workspace/` when running `npm run dev`)
- Approval gates for file changes, deletions, and shell commands
- Conversation memory, generated thread titles, and task tracking
- Built-in web search and direct web page fetching
- Recurring schedules that persist across restarts
- Postgres storage (docker compose) for every domain's data, Mastra's memory, run checkpoints and traces
- A bundled Mastra skill that helps coding agents use current Mastra APIs

## Get started

Set your `GROQ_API_KEY` in `.env` or in your environment, then start Postgres, create the app schemas, and run:

```shell
npm run db:up        # local Postgres in docker compose
npm run db:migrate   # dbmate migrations for each domain's own schema
npm run dev
```

Open [http://localhost:4111](http://localhost:4111) in your browser to access [Mastra Studio](https://mastra.ai/docs/studio/overview).

Select **Agent** in Mastra Studio and try one of these prompts:

- `Get the weather forecast for Austin this weekend.`
- `Create a landing page for a Japanese sakura festival.`
- `Check the SPCX stock price now, then check it every minute.`

The agent asks for approval before it changes files or runs commands. When it creates a schedule, it returns an ID that you can use to pause the schedule.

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

Recurring schedules continue to use model tokens until you pause them. Ask the agent to pause a schedule with the ID returned by `start_schedule`.

## Making it yours

The code is split into two domains, each with its own Mastra instance (see `AGENTS.md`):

- `src/interface-multi-chat/`: the chat agent (`agents/chat-agent.ts`), its tools, and its Mastra instance and storage (`index.ts`, the server entry).
- `src/job-executor/`: the Job Executor, its agents and storage (`mastra.ts`), the jobs page and routes (`http/`), and its public interface (`index.ts`).

- `src/connectors/`: the simulated Gmail and Drive, their tools and the connectors page (`/connectors-ui`).

## Learn more

To learn more about Mastra, visit our [documentation](https://mastra.ai/docs/). If you're new to AI agents, check out our [course](https://mastra.ai/learn) and [YouTube videos](https://youtube.com/@mastra-ai). You can also join our [Discord](https://discord.gg/mastra-ai) community to get help and share your projects.

## Deploy to the Mastra platform

The [Mastra platform](https://projects.mastra.ai) provides two products for deploying and managing AI applications built with the Mastra framework. Learn more in the [Mastra platform documentation](https://mastra.ai/docs/mastra-platform/overview).
