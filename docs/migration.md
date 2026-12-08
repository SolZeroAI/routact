# Migration

Kinhin Relay starts from Apache 2.0 code (see [NOTICE](../NOTICE)) and moves it, in
stages, to the stack below. Each stage lands on `master` with lint, type check, format, knip and the
Vitest suite green.

| Area             | Target                                                                |
| ---------------- | --------------------------------------------------------------------- |
| Package manager  | nub 0.11.2, Node 24.15.0                                              |
| Types            | TypeScript 7.0.2, checked with tsrs (the native TypeScript 7 checker) |
| Lint and format  | Oxlint 1.95.0 with `oxlint-plugin-solzero`, oxfmt 0.80.0, lefthook    |
| Infrastructure   | Alchemy v2 (`packages/infra`), Cloudflare Workers, D1, Queues, DOs    |
| Self-host deploy | `alchemy.new.jsonc`: one-click deploy to your own Cloudflare account  |
| API              | Effect v4 with `effect/http-api` (HttpApi)                            |

## Done

**Stage 1: toolchain.** nub replaces pnpm (workspaces and the catalog live in `package.json`, the
lockfile is `nub.lock`). `nub run typecheck` runs tsrs. `oxlint.config.ts` extends the solzero
`recommended` config, with `reportUnusedDisableDirectives` and no warning level. lefthook's
pre-push hook replaces Husky and lint-staged. CI runs on `master` with nub on GitHub-hosted
runners and skips draft pull requests.

The modules written before the move carry one scoped override in `oxlint.config.ts`
(`inheritedFiles`) for the anti-slop and React compiler rules they don't meet yet. New code, such as
`packages/infra`, gets every rule. Each module leaves that list when the Effect rewrite reaches it.

**Stage 2: Alchemy.** `packages/infra/alchemy.run.ts` declares the deploy: D1 (with
`apps/api/migrations`), the five queues and their consumers, the webhook dead-letter queue and R2
bucket, the Durable Objects, a Secrets Store with the deploy's secrets, a Flagship app, rate limits,
Workers AI, and the `webhooks`, `api`, `agents` and `web` Workers. Settings come from environment
variables (`packages/infra/src/config.ts`), which `alchemy.new.jsonc` lists as deploy parameters.
`KINHIN_RELAY_DOMAIN` is optional: without it each Worker serves on workers.dev.

```sh
nub run infra:dev     # alchemy dev, stage dev
nub run infra:plan    # alchemy plan, stage $ALCHEMY_STAGE or prod
nub run infra:deploy  # alchemy deploy
```

Each command needs a Cloudflare login (`alchemy profile edit --add Cloudflare`), because state lives
in the account.

## Next

**Stage 2, rest.** Bind container applications to `ContainerRunner`, `LintRunner` and
`BlacksmithSyncer` (`Cloudflare.ContainerPlatform`); add the CI archive streams (Pipelines), Email
Sending and the Workflow binding; build `apps/web` before deploy; add the marketing site as a
hosted-only Worker; deploy a `dev` stage and remove the `wrangler.jsonc` files once Alchemy deploys
match them.

**Stage 3: Effect v4 and HttpApi.** In progress.

- Done: `effect` 4.1.5 and `@effect/tsgo` 0.74.1 (`nub run effect:diagnostics`, not a CI gate).
- Done: `apps/webhooks` runs on Effect. `src/api.ts` declares the three webhook endpoints as an
  `HttpApi`, with tagged errors that keep the `@kinhin-relay/errors` body and status;
  `src/ingress.ts` implements them as flat Effect pipelines, logs JSON through the Effect logger,
  and serves through `HttpRouter.toWebHandler`. The Worker's bindings reach handlers as the
  `WorkerEnv` service, provided per request. The existing tests pass unchanged, and the full
  `effectRules` and `observabilityRules` lint sets apply to it (`effectFiles` in
  `oxlint.config.ts`).
- Done: the API serves an Effect `HttpApi` beside Hono (`apps/api/src/effect`). `app.ts` hands each
  moved path to `handleEffectRequest`, which provides the Worker's bindings as `WorkerEnv`.
  Hono's middleware (session, workspace, roles, body limits) still runs first and hands what it
  resolved to the handlers as the `RequestScope` service. Moved so far: `health`, `status`,
  `flags`, `telemetry`, `log-bucket`, `feedback` and the reports (`activity`, `usage`,
  `job-times`, `signals`, `runs`), `me`, `github`, `agents`, `workspaces`, `evaluations` (for the dashboard and for machines), `machines` (enrolling, the dashboard's, and a machine's own routes, including its WebSocket: `fromRoute` passes the Durable Object's 101 back untouched with `HttpServerResponse.raw`), `providers`, `provider-account`, `stripe` (the webhook), `unsubscribe`, Better Auth's own routes under `/api/auth/*` (`src/effect/auth.ts`, through
  [effectful-better-auth](https://github.com/brandhaug/effectful-better-auth), with the per-IP
  sign-in limit) and `admin` (with its AI, prices, providers, Stripe and webhook dead-letter pages). A moved module in `src/routes` exports plain handlers that
  take a `RequestContext` and the request's input (query, params, JSON body, headers, and a
  response status and headers to set); `fromRoute` serves them.
- Done: the middleware runs as `HttpApiMiddleware` (`src/effect/middleware.ts`), listed per
  endpoint in `api.ts`: Access, session (with the D1 session and provider list), user, workspace,
  member, manager, operator, machine, machine owner and the feedback body limit. Each wraps a guard
  in `src/middleware`.
- Done: each middleware provides what it resolved as a typed service (`src/effect/services.ts`:
  `CurrentSession`, `CurrentWorkspace`, `CurrentRole`, `CurrentMachine`, `MachineOwner`,
  `AccessIdentity`); `requestContext` builds `c.var` from them, so the guards return values.
- Done: Hono is gone. `app.ts` sets the log context and hands every request to the Effect web
  handler; an unknown path is the Effect router's NOT_FOUND. Cookies use Effect's `Cookies`.
- Next: handlers read those services instead of `c.var` and call Better
  Auth through the `BetterAuth` service as they turn into Effect code. Each module's tests
  keep passing. Once every route has moved, the shared handlers turn into Effect services and
  join `effectFiles`, leaving `inheritedFiles`.
- Done: the queue and cron handlers run through Effect. `src/effect/queue.ts` loads the provider
  catalog and hands each batch to its queue's consumer (a `QueueConsumers` service, so tests
  inject fakes); `src/effect/scheduled.ts` picks a cron trigger's tasks with `Match` and records
  each outcome. Both run in a span with the Worker's bindings as `WorkerEnv`.
- In progress: the Durable Objects. Each DO class stays a thin shell (storage, alarms, RPC) and
  its work moves to `src/effect`. Storage reaches the Effect code as the `DurableStorage`
  service (`src/effect/durable-storage.ts`). The one-job runner that claims and fails a queued job
  is shared (`src/effect/one-job-runner.ts`: cleanup is an `Effect.ensuring`, removing the runner
  retries once). Done: `StrandedJob`, `ProviderTakeover` (its phases in
  `src/effect/provider-takeover.ts`; the class keeps the alarm and the retry count), `ContainerRunner`
  (`src/effect/container-runner.ts`; its container, waitUntil and token cache reach the Effect
  code as the `ContainerHost` service), `BlacksmithSyncer` (`src/effect/blacksmith-syncer.ts`:
  timeouts with `Effect.timeoutOrElse`, the health wait as an `Effect.retry`, runs one at a time
  behind a `Semaphore`), `LintRunner` (`src/effect/lint-runner.ts`). Promise-based calls run
  through `call` (`src/effect/call.ts`), which fails with a tagged `CallFailed`, and the container
  helpers (`timed`, `waitForServer`) are shared (`src/effect/container-server.ts`). The evaluation Workflow's body is Effect code too (`src/effect/evaluation.ts`: each Workflow
  step goes through the `WorkflowSteps` service, and its loops are `Effect.repeat`). `PickRunner`: its lifecycle (register, wait, claim,
  clean up, retry or replace) is `src/effect/pick-runner.ts`, with each step's failure tagged by
  its stage; what it does with the claimed job stays plain code in `src/routing/pick.ts`. Its
  tests (`src/durable-objects/pick-runner.test.ts`) were written against the old class first.
  Every object runs its Effect work through `runInObject` (`src/durable-objects/run-effect.ts`),
  which yields on microtasks instead of Effect's default `setTimeout(0)`: a timer would open the
  object's input gate between steps that expect to run together.
  `MachineLink`: sending a route's job (mint, send, keep) and recovering a job that never reached
  its runner are `src/effect/machine-link.ts`, with the live socket as the `MachineSockets`
  service. The hibernating socket handlers and the slot bookkeeping (`reserve`, holds, waiting)
  stay in the class: they're synchronous socket work or rely on the input gate staying closed
  across storage calls. Tests for sending were written against the old class first.
  `Router`: the parts that talk to GitHub or to machines (the workspace's shared token, runner
  lists, and handing a waiting job to its machine) are `src/effect/router.ts`, with the object's
  logger, runner list cache and waiting line as the `RouterHost` service. The routing walk, the
  waiting line and claims stay plain code: they decide in memory and rely on the input gate
  staying closed across storage calls.

**Stage 4: release flow.** Done: Tegami replaces changesets for the CLI and the Mac app
(`scripts/tegami.mts`, entries in `.tegami/`, checked by `nub run tegami:lint` in CI). Its
changelog generator keeps the `CHANGELOG.md` shape the site reads. The Release workflow runs
`tegami version` to open the version PR and keeps building and publishing the per-platform CLI
packages itself. Renovate (the shared SolZeroAI preset) replaces Dependabot, container base
images included. The publish workflows (`publish-npm.yml`, `mcp-registry.yml`,
`d1-migrations.yml`) still target the old package names and Cloudflare account and only run on a
`main` branch, so they stay idle until stage 5.

**Stage 5: rename and product.** The product is **Kinhin Relay**. Done: packages
(`@kinhin-relay/*`), the CLI and npm package (`kinhin-relay`, Rust crate `kinhin-relay`), the
`runs-on: kinhin-relay` label, `~/.kinhin-relay`, `KINHIN_RELAY_*` variables, `x-kinhin-relay-*`
headers, Cloudflare resource names, the Mac app (`KinhinRelay` targets, "Kinhin Relay" in copy),
the agent skills, the Claude Code plugin and the release notes.

One host, `relay.kinhin.dev`, serves everything by path. The dashboard Worker (`apps/web`) is its
front door: `/api/webhooks/*` goes to the webhook Worker, `/api/*` and the OAuth discovery
documents to the API, `/mcp` to the MCP server, the dashboard's own routes and files to its SPA,
and every other path (the landing page and `/docs`) to the site Worker. The status page is
`status.relay.kinhin.dev`. IDs follow the domain: Mac bundle ID `dev.kinhin.relay.mac`, MCP
registry name `dev.kinhin.relay/mcp`. The Homebrew tap is `rabinapps/tap`, the actions repo
`RabinApps/kinhin-relay-actions`, and the GitHub Apps `kinhin-relay` and `kinhin-relay-spend`.

Still to set up outside the repo: the `kinhin.dev` zone records, the actions repo, the tap, the
GitHub Apps and a Cloudflare account for the deploy (the Wrangler configs still name the old one).

Next: a Kinhin provider for self-hosted CI alongside the existing providers; keep Stripe billing
for the hosted offering, off when no Stripe key is set.
