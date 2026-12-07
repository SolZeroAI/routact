<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/hero-dark.png">
  <img alt="GitHub Actions jobs go through relayrunner to the first free runner in your order: your machines, self-hosted runners, Blacksmith, then GitHub-hosted." src=".github/readme/hero-light.png">
</picture>

<h1>RelayRunner</h1>

**Route GitHub Actions jobs to the runners you already have.**

<p>
  <a href="https://github.com/apps/relayrunner"><b>Install the GitHub App</b></a> &nbsp;·&nbsp;
  <a href="https://app.relayrunner.dev"><b>Dashboard</b></a> &nbsp;·&nbsp;
  <a href="https://relayrunner.dev/mac/download"><b>Download for Mac</b></a> &nbsp;·&nbsp;
  <a href="https://relayrunner.dev">Website</a> &nbsp;·&nbsp;
  <a href="https://relayrunner.dev/docs/get-started/quickstart">Quickstart</a> &nbsp;·&nbsp;
  <a href="https://relayrunner.dev/docs">Docs</a>
</p>

<p>
  <a href="https://github.com/apps/relayrunner"><img alt="GitHub App: relayrunner" src="https://img.shields.io/badge/GitHub%20App-relayrunner-181717?logo=github&logoColor=white"></a>
  <a href="https://github.com/relayrunner/relayrunner/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/relayrunner/relayrunner/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/relayrunner"><img alt="npm" src="https://img.shields.io/npm/v/relayrunner?color=cb3837&label=npm&logo=npm"></a>
  <a href="https://skills.sh/relayrunner/relayrunner"><img alt="skills.sh" src="https://skills.sh/b/relayrunner/relayrunner"></a>
  <a href="https://relayrunner.dev/docs/reference/mcp"><img alt="MCP server" src="https://img.shields.io/badge/MCP-server-000"></a>
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache%202.0-blue"></a>
</p>

</div>

> [!NOTE]
> **Routact** is a fork of [RelayRunner](https://github.com/relayrunner/relayrunner) (Apache 2.0, see [NOTICE](NOTICE)). It is moving to Alchemy for infrastructure, Effect for the API, and a one-click self-host deploy to your own Cloudflare account, alongside a hosted version. Until the rename lands, the code and docs below still say RelayRunner. See [docs/routact-migration.md](docs/routact-migration.md) for what has changed and what comes next.

Each job goes to the first runner in your order that can take it right now: one of your own machines when it's online and free, an existing self-hosted runner, a hosted provider such as Blacksmith or Depot, or GitHub's hosted runners. You keep your usual push workflow and see the same checks and logs in GitHub.

It's for teams and individuals who want more control over their runners. Tune capacity, try a bigger runner or a different provider, and reorder your runners from the dashboard instead of editing workflows each time. Your runners become interchangeable: a job no longer depends on one service, so it starts sooner when one is busy, and each job can go to the runner that does it for less.

[PRODUCT.md](PRODUCT.md) describes the product in full: how routing works, the runner providers, and the principles behind them.

## Get started

1. **[Install the GitHub App](https://github.com/apps/relayrunner)** on an organization or personal account. Each install is its own workspace, and everyone who can see the install on GitHub is a member.
2. **Connect a machine** with `npx relayrunner connect`. While it runs, the machine takes jobs; Ctrl-C takes it offline. On a Mac with Apple silicon, [RelayRunner for Mac](#relayrunner-for-mac) does the same from the menu bar.
3. **Opt a job in** by adding a relay job in front of it and pointing its `runs-on` at the relay's answer:

   ```yaml
   jobs:
     relay-test:
       uses: relayrunner/actions/.github/workflows/relay.yml@v1
       with:
         os: linux
         cpus: 2

     test:
       needs: relay-test
       runs-on: ${{ needs.relay-test.outputs.runner }}
       steps:
         - uses: actions/checkout@v4
         - run: npm test
   ```

   The relay job gets its answer in about a second and bills no minutes. If nothing fits, it fails with the reason instead of leaving the job queued.

Public repositories never run on connected machines, since anyone could run code there through a pull request. The relay workflow and the optimized checks live in [relayrunner/actions](https://github.com/relayrunner/actions).

## RelayRunner for Mac

Turn your Mac into a runner from the menu bar. See what's running, how long it has left and what ran this week.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/mac-dark.png">
  <img alt="The RelayRunner menu bar menu running a test job with about a minute left, next to the Jobs window listing today's jobs and one job's steps." src=".github/readme/mac-light.png">
</picture>

**[Download the latest version](https://relayrunner.dev/mac/download)** for Apple silicon and macOS 14 or newer, or install it with Homebrew:

```sh
brew install --cask relayrunner/tap/relayrunner
```

It updates itself. See the [Mac app docs](https://relayrunner.dev/docs/get-started/mac-app) for more.

## The dashboard

**Runners.** See what's running and queued right now, which runners are busy, and anything that needs you, like an offline machine with a job waiting.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/runners-dark.png">
  <img alt="The Runners page: running, idle and offline counts, a Needs attention list, jobs running now and queued, and each self-hosted runner's slots." src=".github/readme/runners-light.png">
</picture>

**Router.** Put your runners in order. Each job takes the first one that can run it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/router-dark.png">
  <img alt="The Router page: self-hosted first, then GitHub-hosted, Blacksmith, Groundbox and Checklane each with a $0 spend cap so they stop at their included or free minutes, then BerryBox, pay as you go, with a $10 spend cap." src=".github/readme/router-light.png">
</picture>

**History.** See every run and job, where it ran and how long it waited. A failed job shows the failing step, its log and whether a re-run will likely help.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/history-dark.png">
  <img alt="A failed job in History: it failed at Run pnpm check, looks like a type error that a re-run won't fix, with the log excerpt and step times." src=".github/readme/history-light.png">
</picture>

**Performance.** Compare how long jobs take on each runner.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/performance-dark.png">
  <img alt="The Performance page's runner table: jobs, median wait and run time per runner, with a MacBook Pro 2.7 times faster than ubuntu-latest." src=".github/readme/performance-light.png">
</picture>

**Signals.** Find what makes your CI slow or costly, such as long runner waits and flaky jobs.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/signals-dark.png">
  <img alt="The Signals page: Speed, Cost and Complexity checks with how many passed, then a To look at list that opens with jobs waiting for a runner, broken down by runner." src=".github/readme/signals-light.png">
</picture>

## Use with agents

Give your coding agent the RelayRunner skills, so it can set up machines, route your jobs and read your CI for you:

```sh
npx skills add relayrunner/relayrunner
```

They work with Claude Code, Codex, Cursor and most other agents. See [`skills/`](skills) for what each one does.

In Claude Code or Codex, you can install the plugin instead, which adds the skills and the MCP server together:

```sh
# Claude Code: run inside a session, then run /mcp to sign in
/plugin marketplace add relayrunner/relayrunner
/plugin install relayrunner@relayrunner

# Codex
codex plugin marketplace add relayrunner/relayrunner
codex plugin add relayrunner@relayrunner
codex mcp login relayrunner
```

Without them, the [setup guide](https://relayrunner.dev/setup.md) ([source](docs/agent-install.md)) walks an agent through the whole setup in one prompt.

Agents can also read your workspace through the [MCP server](https://relayrunner.dev/docs/reference/mcp) at `https://agents.relayrunner.app/mcp`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the repository layout, local setup and the conventions for commits and pull requests.

## License

RelayRunner is licensed under the [Apache License 2.0](LICENSE).
