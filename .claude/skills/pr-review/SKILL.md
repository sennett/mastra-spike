---
name: pr-review
description: "Review a pull request in this repo against its architecture checklist: agent efficacy, domain clarity, database performance, code correctness and tests, consistency, and tenant isolation. Posts the findings as one GitHub review with inline comments, so the agent working on the PR can pick them up. Use when asked to review a PR, or to check a branch before opening one."
---

# PR review

Review a pull request against this repo's checklist, then post the findings as **one GitHub review with inline comments**. The agent that owns the PR reads those comments and fixes them, so every comment has to make sense on its own.

## 1. Get the code

- `gh pr view <n> --json title,body,headRefName,headRefOid,files` for what changed and why.
- Clone or check out the head branch somewhere that won't disturb another agent's working tree: use `git worktree add` or a scratch clone, never the clone the PR's author is working in.
- Read **AGENTS.md first**: it's the contract the code is checked against. Then read every changed file in full, not just the diff hunks. Most findings come from how files relate to each other (a migration next to the queries that use it, a tool next to the agent instructions that describe it).
- `gh pr diff <n> > pr.diff`: you need it to place inline comments (step 4).

## 2. Checklist

Check each area. For each finding, note the file, the line, what's wrong, a concrete failure scenario, and the fix.

### Agent efficacy
- **Docs that don't match the code:** every claim in AGENTS.md (and skill files) about the code still holds. Look for examples that point at code doing something else, rules the code doesn't follow, and paths or functions that don't exist.
- **Comments that add nothing:** comments that restate the code, the tool id or the description next to them; comments that record history (that belongs in git); the same explanation copied into several files (schema tables, column comments repeated in TypeScript). Keep one copy, where agents will read it.

### Domain clarity
- **One place per rule:** each domain constraint (allowed states, choices, rules such as "X → ask the user") is written once. Look for enum lists repeated across the SQL `CHECK`, TypeScript types and zod schemas; constants defined in two domains (e.g. the demo tenant); rules repeated in two agents' instructions.
- **Every rule has a unit test:** each domain constraint is covered by a unit test.
- **Small interfaces:** a domain's `index.ts` exposes small, serialisable, typed DTOs, not store records (`any`), whole event logs, or in-process callbacks that won't survive the split into services.
- **No reaching into another domain:** a domain never reads or writes another domain's schema. It also shouldn't encode another domain's internals, e.g. tool names and output fields in a prompt that belongs to the domain that owns those tools.

### Database performance
- **Indexes match the queries:** for every query, check that an index covers its `where` **and** its `order by`. Queries that filter without the tenant (e.g. startup recovery) need their own index, often a partial one.
- **Pagination:** list endpoints and tools take a limit and a cursor. Watch for pages that poll unpaginated endpoints, and for N+1 queries (e.g. loading events and runs per job in a loop).
- **Aggregate in the database:** `count`, `exists`, `filter` and window functions in SQL, not loading a whole table to count or check one row in JavaScript.

### Code correctness and tests
- **Complex logic:** every branch has a unit test: recovery, state machines, parsing, retry/limit logic.
- **Queries with filtering, sorting, grouping or aggregation:** tested, ideally in the store contract (`*.contract.ts`) so the Postgres implementation is tested too, not just the in-memory one.
- **Tenant assertion per query:** every query has a test that creates data in a **second tenant** and asserts it's excluded. A test that only ever uses one tenant doesn't prove anything.
- **Integration:** an integration test covers the happy path of the feature end to end, and it passes. If the PR says a script is incomplete or failing, flag it as blocking.

### Consistency
- **Atomic operations:** an HTTP request, tool call or message either succeeds completely or fails completely. A state change that writes several rows (job + run + event) is one transaction.
- **Races:** look for check-then-act, where a row is read, its state checked, then written unconditionally. A concurrent cancel or resume can be overwritten. Fix with conditional updates (`… where state = any(?)`, 0 rows = lost the race).
- **Idempotency under replay:** durable runs replay tool calls. For each side effect, ask what happens if the process dies halfway and the call runs again. A ledger entry stuck in `started` reruns the side effect, so the callee needs its own idempotency key.
- **Eventual consistency must be guaranteed:** for every crash point between two writes, recovery must bring the data to the right state. Data that only exists in log text, or that is lost if the process dies between writes, fails this.

### Tenant isolation
- Every query is scoped by `tenant_id`, including the child tables (runs, events, ledgers). An optional tenant filter counts as unscoped. A legitimate cross-tenant query (e.g. startup recovery) is a separate, named method.
- Public interface functions take `(tenantId, id)`, not just an id that a model or a URL supplies.
- Later, when the app is multi-tenant: every route requires a valid claim that gives the tenant ID.

## 3. Rank

Order the findings most severe first:
1. **Must fix:** data loss, duplicate side effects, races that overwrite state, failing happy-path integration tests.
2. Tenant isolation.
3. Database performance.
4. Correctness and test gaps.
5. Domain clarity.
6. Agent efficacy.

Verify each finding against the code before posting it. Drop anything you can't point to a line for.

## 4. Post to the PR

Post **one review** with inline comments, not many separate comments. That sends one notification and keeps the review together.

- Inline comments can only go on lines that appear in the diff (added or context lines, right side). Parse `pr.diff` and check every comment's `(path, line)` before posting. If a line isn't in the diff, put the comment on a related line in a file that is, and name the original location in the text.
- Each comment body: `**[<Area>] <claim>**`, then the failure scenario, then `**Fix:**` with a concrete change, plus the test to add. Write it so the agent fixing it needs nothing else.
- The review body: a short overall verdict, the must-fix list with file:line, what to do next, and what can wait for a follow-up PR.
- Build the payload as JSON and post it:

```bash
gh api -X POST repos/<owner>/<repo>/pulls/<n>/reviews --input review.json
# review.json: {"commit_id": "<headRefOid>", "event": "COMMENT", "body": "...",
#               "comments": [{"path": "src/...", "line": 42, "side": "RIGHT", "body": "..."}]}
```

- Use `event: "COMMENT"`. Approving or requesting changes is the user's call.
- If the API returns 422, a comment's line isn't in the diff: fix that line and post again. Don't post the comments one at a time instead.

Finally, give the user the review URL and the must-fix list in a few lines.
