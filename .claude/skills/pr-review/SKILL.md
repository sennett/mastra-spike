---
name: pr-review
description: "Review a pull request in this repo against its architecture checklist: agent efficacy, domain clarity, database performance, code correctness and tests, consistency, and tenant isolation. Posts the findings as one GitHub review with inline comments, so the agent working on the PR can pick them up. On a re-review, checks the earlier review threads against the new code and resolves the ones the author has addressed. Use when asked to review or re-review a PR, or to check a branch before opening one."
---

# PR review

Review a pull request against this repo's checklist, then post the findings as **one GitHub review with inline comments**. The agent that owns the PR reads those comments and fixes them, so every comment has to make sense on its own.

**Mark everything you post.** The skill, the author agent and the user usually post from the same GitHub account, so authorship can't tell them apart. Start every comment, reply and review body you post with this line on its own:

```
**author: pr-review skill**
```

It tells humans and agents who wrote the comment, and it's how a later run finds its own threads (step 2).

## 1. Get the code

- `gh pr view <n> --json title,body,headRefName,headRefOid,files` for what changed and why.
- Clone or check out the head branch somewhere that won't disturb another agent's working tree: use `git worktree add` or a scratch clone, never the clone the PR's author is working in.
- Read **AGENTS.md first**: it's the contract the code is checked against. Then read every changed file in full, not just the diff hunks. Most findings come from how files relate to each other (a migration next to the queries that use it, a tool next to the agent instructions that describe it).
- `gh pr diff <n> > pr.diff`: you need it to place inline comments (step 5).

## 2. Follow up on earlier reviews

If the PR already has review threads from an earlier run of this skill, settle them before looking for new findings. Skip this step on a PR's first review.

- List the threads with GraphQL (the REST API doesn't expose threads or their resolved state):

```bash
gh api graphql -F owner=<owner> -F repo=<repo> -F n=<n> -f query='
query($owner: String!, $repo: String!, $n: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $n) {
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line originalLine
          comments(first: 50) { nodes { author { login } body createdAt } }
        }
      }
    }
  }
}'
```

- Your threads are the unresolved ones whose first comment starts with `**author: pr-review skill**`. Don't go by the GitHub author, which is usually the same account for everyone. Leave every other thread alone, even one that looks like a review finding.
- For each of your threads, decide from the **current code at the head commit** whether it's addressed. For context, read the replies in the thread and `git log <reviewed>..<headRefOid>`, where `<reviewed>` is the `commit_id` of your last review (`gh api repos/<owner>/<repo>/pulls/<n>/reviews`). Don't take "fixed" on trust.
  - **Addressed:** the fix is in, and so is the test the comment asked for (or an equivalent one). A different fix that removes the failure scenario counts.
  - **Answered:** the author replied with a reason not to change it, and the reason holds up against the code. Treat this as addressed.
  - **Not addressed:** anything else, including a partial fix or a missing test. An outdated thread (`isOutdated`) only means the lines moved; check the code it was about.
- Resolve each addressed thread: a one-line reply saying what fixed it (the commit and, if it moved, the file:line), then resolve it.

```bash
gh api graphql -F thread=<id> -F body=$'**author: pr-review skill**\n\nFixed in <sha>: <what changed>.' -f query='
mutation($thread: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $thread, body: $body}) { comment { id } }
}'
gh api graphql -F thread=<id> -f query='
mutation($thread: ID!) { resolveReviewThread(input: {threadId: $thread}) { thread { isResolved } } }'
```

- Leave a thread that isn't addressed open, and reply only if you have something new to tell the author: what's still missing, concretely. Don't restate the original comment.
- Don't raise a still-open thread's finding again as a new comment in step 5.

## 3. Checklist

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
- **The tenant is Mastra's resource ID** (the owner of memory threads), so Mastra's own thread and run checks keep tenants apart. Code reads it with `tenantIdFrom()` and nothing else touches the key: flag any other read or write of `MASTRA_RESOURCE_ID_KEY`, or a tenant taken from anywhere else.
- Every query is scoped by `tenant_id`, including the child tables (runs, events, ledgers). An optional tenant filter counts as unscoped. A legitimate cross-tenant query (e.g. startup recovery) is a separate, named method.
- Public interface functions take `(tenantId, id)`, not just an id that a model or a URL supplies.
- **Every endpoint is accounted for.** List every route the server exposes, not just the ones in the diff: the custom routes, plus Mastra's built-in `/api/*` families (`node_modules/@mastra/server/dist`) and any other framework routes, which go live without appearing in the diff. For each one, check two things:
  - **Auth:** it needs a valid token, or it's a public page with no data (`requiresAuth: false`).
  - **Tenant scope:** its handler reads the tenant from the verified token, never from the request body, query or path. For a Mastra built-in, check that its handler reads `MASTRA_RESOURCE_ID_KEY`. A built-in route that doesn't is refused to tenant tokens, preferably through an allow-list in the auth provider, so a route Mastra adds later is closed by default.
- **Every new route has two tests.** One sends a request without a token and expects 401 (a test that loops over every route a domain's route factory returns covers new routes automatically). The other creates data as one tenant and shows a second tenant can't read or change it, for each operation, not a sample.

## 4. Rank

Order the findings most severe first:
1. **Must fix:** data loss, duplicate side effects, races that overwrite state, failing happy-path integration tests, an endpoint that isn't tenant-scoped (one tenant can read or change another's data).
2. Tenant isolation.
3. Database performance.
4. Correctness and test gaps.
5. Domain clarity.
6. Agent efficacy.

Verify each finding against the code before posting it. Drop anything you can't point to a line for.

## 5. Post to the PR

Post **one review** with inline comments, not many separate comments. That sends one notification and keeps the review together.

- Inline comments can only go on lines that appear in the diff (added or context lines, right side). Parse `pr.diff` and check every comment's `(path, line)` before posting. If a line isn't in the diff, put the comment on a related line in a file that is, and name the original location in the text.
- Each comment body: the `**author: pr-review skill**` line, then `**[<Area>] <claim>**`, then the failure scenario, then `**Fix:**` with a concrete change, plus the test to add. Write it so the agent fixing it needs nothing else.
- The review body: the `**author: pr-review skill**` line, then a short overall verdict, the must-fix list with file:line, what to do next, and what can wait for a follow-up PR. On a re-review, also say how many earlier threads you resolved and list the ones still open.
- If a re-review finds nothing new, don't post an empty review: the replies and resolutions from step 2 are enough.
- Build the payload as JSON and post it:

```bash
gh api -X POST repos/<owner>/<repo>/pulls/<n>/reviews --input review.json
# review.json: {"commit_id": "<headRefOid>", "event": "COMMENT", "body": "...",
#               "comments": [{"path": "src/...", "line": 42, "side": "RIGHT", "body": "..."}]}
```

- Use `event: "COMMENT"`. Approving or requesting changes is the user's call.
- If the API returns 422, a comment's line isn't in the diff: fix that line and post again. Don't post the comments one at a time instead.

Finally, give the user the review URL, the must-fix list, and (on a re-review) which threads you resolved and which are still open, in a few lines.
