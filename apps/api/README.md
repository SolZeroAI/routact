# Kinhin Relay API

The gateway backend: an [Effect](https://effect.website) `HttpApi` on a Cloudflare Worker (`kinhin-relay-api`), with D1 for storage and Durable Objects for anything long-lived. It serves everything under `/api`. The browser never calls it directly: the dashboard Worker (`apps/web`) forwards `/api/*` here over a service binding, so the two share one origin.

It does four jobs:

- **Accounts and workspaces**: sign-in, workspaces, members and GitHub App installations.
- **Routing**: answering each relay job with the runner its job should use, and handing jobs to connected machines.
- **Free checks**: the PR title check, lint, and checks answered without a runner.
- **Reporting**: the activity log, workflow runs, job timings and Actions usage behind the dashboard.

## Routes

| Prefix              | What it serves                                                                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`   | Liveness check. Touches neither auth nor D1.                                                                                        |
| `/api/auth/*`       | [Better Auth](https://www.better-auth.com), with the GitHub App as its GitHub provider, and its organization plugin for workspaces. |
| `/api/me`           | The signed-in user, or `401`.                                                                                                       |
| `/api/workspaces/*` | The active workspace, its machine counts and its runner order.                                                                      |
| `/api/invites/*`    | Workspace invitations.                                                                                                              |
| `/api/github/*`     | Installing the GitHub App, its Setup URL, and claiming installations made straight from GitHub.                                     |
| `/api/machines/*`   | Machine enrollment (`kinhin-relay connect`), the machine WebSocket, pause and resume, and adding existing org and repo runners.     |
| `/api/activity`     | The activity log and its filter options.                                                                                            |
| `/api/runs`         | Workflow runs and their jobs.                                                                                                       |
| `/api/job-times`    | Job durations by run and by machine.                                                                                                |
| `/api/usage/*`      | Free-check savings, short jobs, and Actions minutes from GitHub billing.                                                            |
| `/api/admin/*`      | Operator views (users, workspaces, webhook dead letters), behind Cloudflare Access.                                                 |

Routes that act on a workspace check the session's active workspace and the user's role in it. The route files live in `src/routes/`.

## Webhooks

GitHub webhooks don't come in over HTTP here. [`apps/webhooks`](../webhooks) verifies each delivery and puts it on the `kinhin-relay-github-webhooks` queue, and this Worker's `queue()` handler processes it (`src/ingest/webhook-queue.ts`). Delivery is at least once and unordered, so every handler is idempotent.

Failures retry with backoff for about half an hour, then move to `kinhin-relay-github-webhooks-dlq`, whose consumer archives the message to the R2 bucket `kinhin-relay-webhook-dead-letters` and acks it only once that write succeeds (`src/ingest/dead-letters.ts`). The Access-gated `/api/admin/webhooks/*` routes list, replay and discard them, and an hourly cron emails operators when they pile up (see [docs/cloudflare-access.md](../../docs/cloudflare-access.md#webhook-dead-letters)).

- `installation` and `installation_repositories` keep `github_installation` current: account, suspension and repository selection; `deleted` removes the row and its repos. They and `repository` events also keep `github_repository` current, so activity can be labeled by repo (`src/github/repositories.ts`).
- `workflow_job` drives routing (below), and every finished job's timing goes to the usage report (`src/ingest/job-timings.ts`).
- `workflow_run` records each run's title, trigger and status for the Runs page.
- `pull_request` and `check_suite` start the PR title and lint checks.

## Routing

There's no repo opt-in: a job with `runs-on: kinhin-relay` from a connected installation is the opt-in. Users add it with the relay reusable workflow from [RabinApps/kinhin-relay-actions](https://github.com/RabinApps/kinhin-relay-actions); this code calls that job the pick. `src/routing/routing.ts` describes the flow, and [docs/architecture/pick-runner.md](../../docs/architecture/pick-runner.md) covers the pick runner in depth.

1. On `queued`, the consumer wakes a `PickRunner` Durable Object keyed by job id. It mints a one-job (JIT) runner in the job's org (or, for a personal account, on the job's repo) with the App's installation token and claims the pick through GitHub's runner protocol (`src/routing/runner-protocol.ts`). A runner that gets no job within four minutes is deleted.
2. The `PickRunner` asks the workspace's `Router`, which walks the workspace's runner order (`decideRoute`). A machine step reserves a machine and answers a one-time label `rr-<route id>`; a `github` or hosted provider step (such as `depot`) answers the job's own label for that provider. When nothing fits, the pick fails with the reason. Either way the walk is recorded in the activity log.
3. The workflow's next job runs on that label. When its `queued` webhook arrives, the route is claimed and the machine's `MachineLink` Durable Object, which holds the machine's WebSocket, mints a JIT runner on the label and sends the machine a `run` message.

Machines never take a public repo's jobs. The App needs the org permission "Self-hosted runners: Read & write" for orgs, and the repository permission "Administration: Read & write" for personal accounts, whose runners register per repo (`installationRunnerScope` in `src/github/installations.ts`). Org pick runners join the org's Default runner group, which has to allow public repositories for public repos; personal repos have no runner groups. [docs/github-app.md](../../docs/github-app.md) lists every App permission and why.

## Free checks

Two checks need no VM. A pick job whose only steps are `RabinApps/kinhin-relay-actions/checks/*` is answered by the `PickRunner` itself (`src/checks/native-checks.ts`). That needs a runner group open to the repo, so public repos use the App's check run instead: on `pull_request` opened, reopened, synchronize or a title or description edit, repos whose `kinhin-relay.yml` (in `.github/` or the root, on the default branch) sets `checks: pr-title: true` get a **PR title** check run that passes a Conventional Commit title, and `checks: pr-description: true` a **PR description** check run that fails an empty description (`src/checks/pull-request-checks.ts`, `src/checks/repo-config.ts`). An edit reruns only the check for what changed. An invalid `kinhin-relay.yml` fails the PR title check with the reason. It needs the App permissions "Checks: Read & write", "Pull requests: Read" and single-file "Contents: Read" on `kinhin-relay.yml` and `.github/kinhin-relay.yml`, and the Pull request event.

### Lint

Lint runs through a second, opt-in GitHub App, **Kinhin Relay Checks** (App ID in `GITHUB_CHECKS_APP_ID`, key in the Secrets Store as `GITHUB_CHECKS_APP_PRIVATE_KEY`; permissions Contents: Read, Checks: Read & write, Pull requests: Read; events Pull request and Check suite). Its webhooks arrive tagged `app: "checks"` from `/api/webhooks/github-checks`. Installing it does nothing until a repo asks for lint, in one of two ways:

- **`kinhin-relay.yml`**: `checks: lint: [oxlint, typos]`, or `{ tools, paths }` to scope it. On pull request opened, reopened or synchronize, and on "Re-run all checks" (check_suite rerequested), the consumer wakes a `LintRunner` Durable Object keyed by `repo@sha` (`src/checks/lint-check.ts`, `src/durable-objects/lint-runner.ts`).
- **A native job**: a `runs-on: kinhin-relay` job whose step is `RabinApps/kinhin-relay-actions/checks/lint@v1` with a `tools` input (and optional `paths`). The `PickRunner` hands it to a `LintRunner` keyed by `job:<id>`, which lints the job's commit (the PR head, else `github.sha`) with the job's own tools, ignoring `kinhin-relay.yml`, and completes the job as passed or failed. Put it in a `workflow_dispatch` workflow to lint a branch on demand from the Actions tab. The commit is downloaded with the job's own `GITHUB_TOKEN` (`system.github.token` in the job message), which is scoped to the repo and the workflow's `permissions`, revoked when the job completes, and never stored. A repo with the Checks App gets the check runs as usual; a repo without it gets the problems as annotations on the job, each on its file and line. Either way the job gets its steps and a log per step (`src/reports/job-logs.ts`), sent to the results service the job message names, so `gh run view --log` shows what each tool reported.

Either way, the `LintRunner` opens a `Lint / <tool>` check run per tool, boots the lint container ([`packages/lint-runner`](../../packages/lint-runner), `standard-1`, no internet access), streams the commit's tarball into it, and finishes each run with its tool's problems as annotations (the first 50). actionlint reads the repo's `.github/actionlint.yaml` (passed explicitly, since a tarball has no `.git`); without one it gets a config that knows the `kinhin-relay` and `kinhin-relay-container` labels, so a repo with its own file should list them there. Only orgs in `CONTAINER_RUNNER_ORGS` get lint, like container runners.

## Container runners

Jobs with `runs-on: kinhin-relay-container` run on a real runner in a Cloudflare Container (`src/routing/container-runner.ts`, `src/durable-objects/container-runner.ts`). On `queued`, a `ContainerRunner` Durable Object keyed by job id mints a one-job JIT runner on that label and starts a `standard-1` container (½ vCPU, 4 GiB) from GitHub's runner image with Node 24, pnpm, oxlint and oxfmt preinstalled (`container/Dockerfile`). Node sits in the tool cache, so `actions/setup-node` with `node-version: 24` needs no download. The runner takes one job and exits, which stops the container. A one-minute alarm stops a container whose runner got no job within 10 minutes or ran past an hour, and deletes its runner.

Only orgs in `CONTAINER_RUNNER_ORGS` get containers, since each one is billed to this account. Runners join the org's runner group named **Default Public** when it exists, and Default otherwise. Container runners are one-job and disposable, so that group can safely allow public repositories. `pnpm run deploy` builds and pushes the image only when `container/` changed (see [Deploy](#deploy)).

## Actions usage

Every 15 minutes a cron reads each connected account's Actions usage from GitHub billing (`src/providers/minutes/actions-billing.ts`). For an org: `GET /orgs/{org}` for the plan, `/organizations/{org}/settings/billing/usage` for this UTC month's rows, and `/settings/billing/budgets` for the Actions budget, all with the installation token (needs Organization Administration: read). For a personal account: `GET /user` for the plan and `/users/{user}/settings/billing/usage`, with the owner's own token from their Kinhin Relay sign-in (needs the account permission Plan: read, which GitHub doesn't grant to installation tokens). The owner must be in the workspace and have signed in since Plan was added; no budget is read. Each poll reads the whole month and replaces that installation's `actions_usage` rows (one per repo and SKU, summed over the month) in a single insert; `actions_billing` holds the plan, budget and last error; `actions_usage_reading` keeps 48 hours of running totals for the burn rate. `GET /api/usage/actions` returns each of the workspace's accounts: plan quota, minutes used in private and unknown repos (in Linux 2-core minutes), gross and net USD, burn rate per hour, and a reason when it's not available (enterprise orgs, a missing permission, a personal account whose owner needs to sign in again, an unknown plan). An account GitHub refused is read again after 6 hours, or sooner once its installation changes or the org installs the Spend App.

An org in a GitHub enterprise shares the enterprise's minutes, which GitHub only reports to the enterprise (`src/github/enterprise.ts`). An enterprise owner can install the App on the enterprise; that install gets only its enterprise permission (Enterprise billing: read), no repos and no webhooks. It's a `github_installation` row with account type `Enterprise`, its slug as the login, and no workspace. The poll finds new ones in `GET /app/installations` (the Setup URL records one too), reads `/enterprises/{slug}/settings/billing/usage` and budgets with its token, and links each org the report names (`github_enterprise_organization`). An org with a link is judged against the enterprise's report and its 50,000 included minutes.

The same cron sweeps stale pick runners (`src/routing/pick-sweep.ts`). The hourly cron checks dead letters and drops job timings and workflow runs past retention.

## Layout

- `src/effect/api.ts` declares every endpoint as an Effect `HttpApi`, with the middleware each one runs (`src/effect/middleware.ts`, over the guards in `src/middleware`). Endpoints behind `SessionMiddleware` get `c.var.auth`, `c.var.user`, `c.var.session` and `c.var.db`. The auth instance is made per request because Workers only hand out bindings per request. `src/app.ts` sets the log context and hands every request to the Effect handler (`src/effect/handler.ts`). Better Auth's cookie cache is on, so most session checks skip D1.
- Workspaces are Better Auth organizations stored under gateway names: `workspace`, `workspace_member`, `workspace_invitation` and `session.active_workspace_id` (mapped in `workspaces()` in `src/auth/auth.ts`). `github_installation` is keyed by the installation id with one nullable `workspace_id`, so a workspace connects many installations and each installation belongs to at most one workspace (null while unclaimed). Routes that act on a workspace go behind `WorkspaceMiddleware` (`requireWorkspace` in `src/middleware/workspace.ts`), which checks membership in D1.
- `src/db/schema.ts` is the Drizzle schema for D1. `pnpm db:generate` writes migrations into `migrations/`, and Wrangler applies them. See [Migrations](#migrations).
- `src/durable-objects/` holds the Durable Objects: `PickRunner` (one per pick job), `Router` (one per workspace, holding machine reservations and routes), `MachineLink` (one per machine, holding its WebSocket), `LintRunner` (one per commit or lint job), `ContainerRunner` (one per container job) and `BlacksmithSyncer` (one per workspace, running Blacksmith's CLI in [`packages/blacksmith-cli`](../../packages/blacksmith-cli) to read the workspace's Blacksmith usage with its connected org token). Logic that doesn't need Durable Object APIs, such as `src/routing/routing.ts` and `durable-objects/machine-session.ts`, lives beside them so it can be tested on its own.

## Migrations

Change `src/db/schema.ts`, then run `pnpm db:generate`. Drizzle names the file with a UTC timestamp prefix (`20261104160202_workspaces.sql`), so two branches that each add a migration don't both claim `0002`. Don't use `wrangler d1 migrations create`, which numbers files and skips the Drizzle snapshot. `src/migrations.test.ts` fails on any file that isn't timestamp-prefixed or isn't in `migrations/meta/_journal.json`.

Merging to `main` applies new migrations to the production database: the `Apply D1 migrations` workflow runs `pnpm db:migrate:remote` with the `CLOUDFLARE_API_TOKEN` secret. It is the only thing that migrates production: the Workers Builds deploy (`pnpm run deploy:api`) does not. Migrations must be safe to run against the Worker that's already deployed, since the workflow can land before the new Worker does.

The first four migrations were renamed from `0000_init.sql`, `0001_workspaces.sql`, `0002_installation_repository_selection.sql` and `0003_installation_github_state_at.sql`. Wrangler tracks applied migrations by filename, so `db:migrate:local` and `db:migrate:remote` first run `scripts/rename-legacy-migrations.sql`, which renames those rows in `d1_migrations` and does nothing on a fresh database or once they're renamed. It can go once every database (including your local `.wrangler` state) has been migrated with it.

## Run it locally

```sh
cp .dev.vars.example .dev.vars   # fill in the GitHub App's OAuth client and a secret
pnpm db:migrate:local
pnpm dev                          # http://localhost:8787/api/health
```

## Deploy

Deploys still go through Wrangler (`wrangler.jsonc` pins the Kinhin Relay account). The one-time setup below uses the [cf CLI](https://developers.cloudflare.com/cf/), which reads the account from `CLOUDFLARE_ACCOUNT_ID`, so load the repo's `.env` first (`set -a; source .env; set +a`). Then:

```sh
pnpm db:migrate:remote      # the D1 Migrations workflow does this on merge to main; only needed by hand for a new database
cf workers secrets update BETTER_AUTH_SECRET --worker kinhin-relay-api --type secret_text --text "$(openssl rand -base64 32)"
                            # and GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET the same way
cf r2 buckets create --name kinhin-relay-webhook-dead-letters   # once; a deploy fails until it exists
cf r2 buckets lifecycle update kinhin-relay-webhook-dead-letters \
  --rules '[{"id":"expire-30d","enabled":true,"conditions":{"prefix":""},"deleteObjectsTransition":{"condition":{"type":"Age","maxAge":2592000}}}]'
pnpm run deploy:api         # from the repo root; deploys only, no migrations
```

`pnpm run deploy` (`scripts/deploy.ts`) runs `wrangler deploy` without rebuilding container images that haven't changed. It tags each image (`container/`, `packages/lint-runner/`) by a hash of its folder. When the Cloudflare registry already has that tag, it reuses the image. Otherwise it builds and pushes it with `wrangler containers build --push`, which needs Docker. It then deploys from `wrangler.deploy.jsonc`, a generated copy of `wrangler.jsonc` that points each container at its digest-pinned image. Plain `wrangler deploy` still works but rebuilds both images every time. Pass `--dry-run` to see which images would be built.

`GITHUB_APP_PRIVATE_KEY` comes from the account's Secrets Store, not a Worker secret, and a deploy fails until it exists there. Store it once as PKCS#8 PEM (GitHub downloads PKCS#1, which WebCrypto can't import):

```sh
cf secrets-store secrets create eac3493b9fef4234a832f5f3fdcc8a41 --body "$(jq -n \
  --arg v "$(openssl pkcs8 -topk8 -nocrypt -in kinhin-relay.*.private-key.pem)" \
  '[{name: "GITHUB_APP_PRIVATE_KEY", value: $v, scopes: ["workers"]}]')"
```

The browser never talks to this Worker directly: the dashboard Worker (`apps/web`) forwards `/api/*` here over a service binding, so `BETTER_AUTH_URL` (in `wrangler.jsonc` vars) is the shared host's origin, `https://relay.kinhin.dev`. `.dev.vars` overrides it for local dev. Deploy this Worker before `apps/web`, since the binding needs it to exist. The GitHub App's callback URL is `<BETTER_AUTH_URL>/api/auth/callback/github`. Its webhook URL, `https://relay.kinhin.dev/api/webhooks/github`, reaches the webhooks Worker (`apps/webhooks`), not this one.

### Sign-in on dashboard previews

Workers Builds previews of the dashboard (`<alias>-kinhin-relay-app.relayrun.workers.dev`) forward `/api/*` to this production Worker too, so a signed-in preview acts on production data. Better Auth's `oAuthProxy` plugin makes sign-in work there without another GitHub callback URL: GitHub always returns to `<BETTER_AUTH_URL>/api/auth/callback/github`, production exchanges the code and redirects to `<preview>/api/auth/callback/github/oauth-proxy` with the profile encrypted under `BETTER_AUTH_SECRET` (valid for 60 seconds), and the preview sets the session cookie. On `relayrun.workers.dev` hosts that cookie is shared across the whole domain (`SESSION_COOKIE_DOMAIN`), so signing in once on production workers.dev or any preview signs you in on every preview URL, per-branch and per-commit alike; signing out anywhere there signs you out everywhere there. Other hosts keep host-only cookies. Only origins matching `PREVIEW_ORIGINS` (wrangler vars) can start a proxied sign-in; any other host gets handed back to production. The old dashboard host `kinhin-relay-app.relayrun.workers.dev`, which older CLIs still open, is in `PREVIEW_ORIGINS` too, so it signs in the same way. When the dashboard moves to its own custom domain for good, point `BETTER_AUTH_URL` there, add its callback URL to the GitHub App, and update `PREVIEW_ORIGINS` together.
