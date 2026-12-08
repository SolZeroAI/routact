---
title: Route GitHub Actions jobs to any runner
sidebar:
  label: Overview
description: Kinhin Relay routes each GitHub Actions job to the first runner in your list that can take it, from your own machines to hosted runners.
---

Kinhin Relay is a router for GitHub Actions. You tell it which runners a job may use, and it sends each job to the first one in your list that can take it right now: your laptop when it's online and free, a self-hosted runner your org already has, a hosted provider such as Blacksmith or Depot, or GitHub's hosted runners.

Your workflows stay the same. Checks keep their names and logs stay in GitHub. You change where jobs go, and how big a runner each one gets, from the dashboard, with no commit.

## Why use it

- **You want to try another provider.** Add it to your runner order and compare its wait and run times with your other runners on the Performance page. Your workflows stay as they are.
- **A job needs a bigger runner.** Move it from 2 vCPU to 4 on the Router page, on any provider, without editing the workflow.
- **Jobs wait for a busy runner.** Put a second provider after the first, and a job that would queue goes to whichever one is free.
- **Your minutes ran out.** Coding agents push all day and use up a plan's included minutes early in the month. Send jobs to a machine you already own first, and keep GitHub as the fallback.
- **Your bill spiked.** Use your included minutes, then switch to your own machines before you pay overage.
- **macOS builds cost 10x.** Run them on the Mac on your desk, and fall back to hosted Macs when it's asleep.
- **One spare machine isn't enough.** A home server or old laptop is free, but jobs queue behind each other. It only gets a job when it's idle, and the rest go to hosted runners.

## How it fits together

- **Workspace.** Your team in Kinhin Relay. Each one is a GitHub organization or personal account with the Kinhin Relay GitHub App installed, and its members come from GitHub.
- **Runners.** Where jobs can run: machines you connect with the CLI, self-hosted runners you already have, hosted providers and GitHub-hosted runners. See [Providers](/docs/runners/providers).
- **Relay job.** A small job you add in front of each job you want routed. It says what the job needs, such as Linux, and finishes in about a second, with no runner and no billed minutes. See [Routing](/docs/concepts/routing).
- **Runner order.** The order the workspace tries runners in, set on the dashboard's Router page. See [Runner order](/docs/concepts/runner-order).

```yaml
jobs:
  relay-test:
    uses: RabinApps/kinhin-relay-actions/.github/workflows/relay.yml@v1
    with:
      os: linux # any available Linux runner

  test:
    needs: relay-test
    runs-on: ${{ needs.relay-test.outputs.runner }}
    steps:
      - uses: actions/checkout@v4
      - run: npm test
```

Each job on a machine gets a fresh one-job runner, so nothing is left behind between jobs. Public repositories never run on your machines.

## Next

- [Quickstart](/docs/get-started/quickstart): a green job on your own machine in a few minutes.
- [Principles](/docs/concepts/principles): the rules routing follows.
