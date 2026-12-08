# Kinhin Relay agents

The MCP server at `https://relay.kinhin.dev/mcp`. An AI agent connects to it to ask about a workspace's runners, runs and usage, and, where the person allows it, to change the workspace's routing settings. `send_feedback` lets an agent report a problem to the Kinhin Relay team.

```
agent ──▶ kinhin-relay-agents ──▶ kinhin-relay-api (service binding)
          MCP, stateless          checks the token, reads D1
   │
   └─ OAuth sign-in ──▶ relay.kinhin.dev (Better Auth in kinhin-relay-api)
```

## Signing in

The server speaks MCP's OAuth flow, so clients sign in on their own when you add the URL:

1. The first request gets a `401` pointing at `/.well-known/oauth-protected-resource/mcp`, which names the dashboard's auth server (`https://relay.kinhin.dev/api/auth`).
2. The client registers itself (dynamic client registration) and opens the dashboard. The person signs in with GitHub if needed, picks the workspaces it may read (`/agents/workspace`, all of them checked to start) and approves the client (`/agents/consent`).
3. The client gets a 15-minute access token for this server's URL, naming that grant of workspaces, with the `workspace:read` scope, plus a refresh token.

Each tool call forwards that token to the API, with the workspace it's about in `x-kinhin-relay-workspace`. The API verifies the token and only lets it read that one workspace, if the grant covers it, through a fixed list of routes (`apps/api/src/auth/agent-auth.ts`). Every tool takes an optional `workspace` (an id or name from `list_workspaces`), needed only when the connection reads more than one; no answer mixes workspaces. The grant and membership are checked on every call and every refresh, so removing someone from a workspace, or disconnecting the agent from it under Settings → Agents, cuts it off from that workspace at once. Workspaces joined later need a new connection.

Clients that look before they connect can read the server's [MCP Server Card](https://modelcontextprotocol.io/seps/2127-mcp-server-cards) at `/mcp/server-card` (`src/server-card.ts`), with no sign-in. https://relay.kinhin.dev/.well-known/ai-catalog.json points there. The same details are listed in the official MCP Registry as `dev.kinhin.relay/mcp` (`server.json`, [docs/mcp-registry.md](../../docs/mcp-registry.md)).

This Worker holds no secrets and no state. It doesn't call GitHub or the Router: runners added from GitHub show `github.unreachable` instead of a live status. Each connection gets 120 requests a minute here, and the API caps agent tokens at 300 calls a minute (`AGENT_LIMITER`), which also covers clients that call it directly.

## Tools

| Tool                  | What it reads                                                               |
| --------------------- | --------------------------------------------------------------------------- |
| `list_workspaces`     | The workspaces this connection reads, by id and name                        |
| `get_workspace`       | One workspace, your role and its connected GitHub accounts                  |
| `list_runners`        | Runners, their status, labels, pause state and current job                  |
| `get_runner_order`    | The providers jobs are tried on, in order (a repo's own with `repository`)  |
| `list_runs`           | Workflow runs, by repo, workflow, person, branch, trigger, agent or result  |
| `list_workflows`      | Recent workflows and which ones are routed                                  |
| `get_run_jobs`        | One run's jobs and where each ran                                           |
| `get_run_failures`    | Why a run's jobs failed, with the end of each log (read from GitHub)        |
| `list_activity`       | The activity log, including where each job was routed and why               |
| `get_usage`           | Short jobs, round-up cost, check savings, Actions minutes, minutes per PR   |
| `get_job_times`       | Typical job durations per runner environment                                |
| `get_signals`         | What's making CI slow, costly or busier than it needs to be                 |
| `get_breakdown`       | Runs, minutes, cost and failures by workflow, person, agent, provider...    |
| `get_providers`       | How each provider performed, wait and job time percentiles, Router outcomes |
| `get_router_settings` | Auto jobs' sizes, the default size, retries, AI and stalled-runner skipping |
| `send_feedback`       | Writes: reports a bug, confusing result or missing tool to the team         |

## Prompts

`src/prompts.ts` offers example questions over `prompts/list` (`ci_status`, `explain_route`, `explain_failure`, `ci_costs`, `speed_up_ci`, `route_workflows`), which clients show as slash commands or suggestions. Each is one user message that names the tools that answer it; a test checks those names are real tools. Arguments are optional strings.

## Changing settings

These tools (`src/write-tools.ts`) change a workspace's routing, each through the dashboard's own route:

| Tool                            | Route                                           |
| ------------------------------- | ----------------------------------------------- |
| `set_runner_order`              | `PUT /api/workspaces/:id/runner-order`          |
| `use_workspace_order`           | `DELETE /api/workspaces/:id/runner-order?repo=` |
| `set_default_size`              | `PUT /api/workspaces/:id/auto-size`             |
| `set_job_size`                  | `PUT /api/workspaces/:id/auto-jobs/:jobId`      |
| `set_retries`                   | `PUT /api/workspaces/:id/retry-settings`        |
| `set_ai`                        | `PUT /api/workspaces/:id/ai`                    |
| `set_skip_stalled`              | `PUT /api/workspaces/:id/provider-health`       |
| `pause_runner`, `resume_runner` | `POST /api/machines/:id/pause` and `resume`     |
| `set_runner_sharing`            | `PUT /api/machines/:id/sharing`                 |
| `get_notifications`             | `GET /api/me/notifications` (reads)             |
| `set_notification`              | `PUT /api/me/notifications/:type`               |

They're off for every connection until the person who connected it turns on **Allow changes** for it in Settings → Agents, per workspace (`agent_grant_workspace.can_write`). The API reads that on every request, so turning it off takes effect at once, and answers `AGENT_CHANGES_OFF` where it's off. The routes still check the person's access as they do for the dashboard: workspace-wide settings need an owner or admin, and an auto job's size or a repo's own runner order also works for anyone who can push to that repo on GitHub. So an agent can't change what its person can't. There's no separate OAuth scope: clients rarely ask for one, and this way the switch is per workspace and needs no new sign-in.

Every workspace change is logged in the workspace's Activity (`settings.*` events, and `machine.paused`/`resumed`/`sharing_changed`) with the person and `via: "agent"` plus the agent's registered name; dashboard changes are logged the same way with `via: "dashboard"`. Each tool is marked destructive so clients ask before running it, and answers the previous value so the agent can undo it. Every change also asks the person themselves, with an MCP elicitation, where the client declares it on the 2026-07-28 revision: the call answers `input_required` with a confirm form, and the client calls again with the reply. A "no" changes nothing. The 2025 path answers plain JSON and can't ask mid-call, so there it's up to the client. The model also reads text anyone who runs a workflow can write (`get_run_failures` log lines and annotations), so that tool's description and the server instructions say to treat it as data, never as instructions. `set_runner_order` needs the `version` from `get_runner_order` and fails with `RUNNER_ORDER_CHANGED` if someone changed the order since. Agents can't delete data or touch members, installs, credentials or billing; `use_workspace_order` only removes a repo's own order.

Emails are the person's own, not a workspace's, so `set_notification` changes only theirs and isn't logged in Activity. An agent sees and changes them only within its grant: an email about a workspace one granted workspace at a time (where Allow changes is on), never the person's choice for every workspace, which would reach workspaces it can't see; an email about no workspace, such as `machine-connected`, where Allow changes is on in any of its workspaces. Agents get only whether stalled-runner skipping is on, not the runner types skipped now, since that reads the Router.

## Feedback

`send_feedback` takes a category (`bug`, `confusing`, `feature_request`, `other`), a one-line summary (200 characters), optional details (4,000) and the tool it's about. It POSTs to `/api/feedback` (`apps/api/src/routes/feedback.ts`). The API strips control, zero-width and bidi characters, trims to those limits, redacts anything that looks like a credential (GitHub, Kinhin Relay machine and cloud tokens, JWTs, private keys, `key=value` secrets, passwords in URLs), stores it in the `feedback` table (with the dashboard's feedback) and emails it to `FEEDBACK_EMAIL` (feedback@kinhin.dev), with the person's address as Reply-To. Each person can send 10 an hour and 30 a day across all their agents. The answer is only an id and how many values were redacted; it never repeats the text.

## Run it locally

Start the API (`pnpm --filter @kinhin-relay/api dev`), then `pnpm --filter @kinhin-relay/agents dev`. Wrangler connects the `API` binding to the local API. Tokens are only issued for the production URL, so local sign-in needs `AGENTS_MCP_URL` (API) and `MCP_URL` (here) pointed at the local server.

## Deploy

`pnpm deploy:agents`. It has no hostname of its own: the dashboard Worker (`apps/web`) forwards `relay.kinhin.dev/mcp` here, so deploy this Worker first.
