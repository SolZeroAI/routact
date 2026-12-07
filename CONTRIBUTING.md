# Contributing to Kinhin Relay

This guide covers how the repository is laid out, how to run it locally and the conventions for commits and pull requests.

## Repository layout

This is a nub workspace. The apps are deployed as Cloudflare Workers, except the CLI, which is published to npm.

| App                              | What it is                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| [`apps/api`](apps/api)           | The gateway: auth, workspaces, routing, the webhook queue consumer and the Durable Objects. |
| [`apps/web`](apps/web)           | The dashboard, a React SPA that reaches the API over a service binding.                     |
| [`apps/webhooks`](apps/webhooks) | Verifies GitHub webhook deliveries and queues them for the API.                             |
| [`apps/agents`](apps/agents)     | The MCP server agents connect to, read-only, at agents.relayrunner.app/mcp.                 |
| [`apps/cli`](apps/cli)           | The `kinhin-relay` CLI, in Rust, that connects a machine to a workspace.                    |
| [`apps/mac`](apps/mac)           | Kinhin Relay for Mac, a menu bar app that runs the CLI's `connect` for you.                 |
| [`apps/site`](apps/site)         | The public site at [relayrunner.dev](https://relayrunner.dev): landing page and docs.       |

| Package                                                  | What it is                                                             |
| -------------------------------------------------------- | ---------------------------------------------------------------------- |
| [`packages/access`](packages/access)                     | Cloudflare Access JWT checks and the gate for operator `/admin` views. |
| [`packages/activity`](packages/activity)                 | Activity log event schemas and feed types shared by the API and web.   |
| [`packages/email`](packages/email)                       | Transactional email templates.                                         |
| [`packages/github-webhooks`](packages/github-webhooks)   | Webhook signature checks and the compact queue message format.         |
| [`packages/lint-runner`](packages/lint-runner)           | The lint container image and its protocol with the API.                |
| [`packages/machine-protocol`](packages/machine-protocol) | Messages between a connected machine and the gateway.                  |
| [`packages/runner-order`](packages/runner-order)         | The runner order schema, defaults and labels.                          |

Each app and package has its own README. Longer write-ups live in [`docs/`](docs): [Cloudflare Access](docs/cloudflare-access.md), the [GitHub App](docs/github-app.md) and the [pick runner](docs/architecture/pick-runner.md).

## Development

Use the Node.js version in `.nvmrc` (24.15.0) and nub (pinned by `packageManager` and `devEngines`). Then, from the repository root:

```sh
nub install
nub run check
```

`nub run check` runs everything CI runs:

- `nub run lint` runs Oxlint with the solzero rules.
- `nub run format` formats with oxfmt; `nub run format:check` verifies it.
- `nub run typecheck` checks types with tsrs (the native TypeScript 7 checker) without emitting JavaScript.
- `nub run test` runs the Vitest suite once; `nub run test:watch` reruns affected tests as files change.

Write code in TypeScript and put tests next to the code they cover, as `*.test.ts` or `*.test.mts`. `nub install` sets up a lefthook pre-push hook that runs the type check, Oxlint, and oxfmt before each push. In VS Code or Cursor, install the recommended Oxc extension to format on save.

The CLI (`apps/cli`) needs Rust (rustup); `cargo test` there runs its tests, and `nub run kinhin-relay` runs it.

To run the stack locally, start the API and the dashboard (see [`apps/api`](apps/api#run-it-locally) and [`apps/web`](apps/web#develop)).

### Environment files

Each place that reads local settings has an example to copy. The copies are gitignored.

| Example                                                    | Copy to     | For                                                                         |
| ---------------------------------------------------------- | ----------- | --------------------------------------------------------------------------- |
| [`.env.example`](.env.example)                             | `.env`      | Cloudflare API credentials and the Access service token for admin commands. |
| [`apps/api/.dev.vars.example`](apps/api/.dev.vars.example) | `.dev.vars` | The API's local secrets: Better Auth and the GitHub App's OAuth client.     |
| [`apps/web/.env.example`](apps/web/.env.example)           | `.env`      | Where the dashboard's dev server proxies `/api`.                            |

The webhooks Worker has none: its secrets live in the Secrets Store (see [`apps/webhooks`](apps/webhooks#run-it-locally)). The CLI reads `KINHIN_RELAY_URL` and `KINHIN_RELAY_HOME` from the shell (see [`apps/cli`](apps/cli)).

## Commits and pull requests

Commit messages and pull request titles use [Conventional Commits](https://www.conventionalcommits.org/), such as `feat(api): add runner order rules`. [AGENTS.md](AGENTS.md) has the full conventions, which apply to people and coding agents alike.
