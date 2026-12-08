---
title: Fix "Waiting for a runner to pick up this job" in GitHub Actions
description: Why a GitHub Actions job stays on "Waiting for a runner to pick up this job", how to fix each cause, and how to send it to another runner.
sidebar:
  label: Waiting for a runner
head:
  - tag: title
    content: '"Waiting for a runner to pick up this job" | Kinhin Relay'
---

"Waiting for a runner to pick up this job" means GitHub has queued the job and no runner has taken it. GitHub doesn't say why, and cancels the job after 24 hours.

## Why the job is waiting

- **No matching runner is online.** The self-hosted runner is stopped, asleep or disconnected. Start it again.
- **Every runner is busy.** Each runner takes one job at a time, so the job waits for one to finish.
- **The labels don't match.** A runner needs every label in `runs-on`. Check for a typo, or a label the runner doesn't have.
- **The runner group leaves the repo out.** An org's runner group lists the repos that may use its runners. Add the repo in the org's Actions settings.

The steps below stop the next job from waiting the same way.

## 1. Route the job through Kinhin Relay

Add the runners you already have from the **Runners** page, or run `npx kinhin-relay connect` on a Mac or Linux computer. Then give the job a relay, which picks its runner:

```yaml
jobs:
  relay-test:
    uses: RabinApps/kinhin-relay-actions/.github/workflows/relay.yml@v1
    with:
      machine: self-hosted
      github: ubuntu-latest

  test:
    needs: relay-test
    runs-on: ${{ needs.relay-test.outputs.runner }}
    steps: ...
```

See the [Quickstart](/docs/get-started/quickstart) for the full setup.

## 2. Give it somewhere else to go

On the **Router** page, keep **GitHub-hosted** or a hosted provider after **Self-hosted** in the [runner order](/docs/concepts/runner-order). A job whose runner is busy, offline or paused then goes to the next step straight away.

## What you see when no runner can take the job

The relay fails straight away and names the reason, such as:

> No runner available: no self-hosted machine is online and idle; `github` isn't set on this relay.

The reason you can fix comes first. It shows in:

- The relay's log and the run's summary page, with a link to the dashboard page that fixes it.
- A failed **Kinhin Relay: couldn't route** check on the pull request. It turns green once a re-run routes.
- The **Activity** page. **Show why** on a job lists each step that was skipped and why, such as labels that didn't match.

If a runner group blocks Kinhin Relay's runners, a failed `Kinhin Relay` check on the commit says what to change.

[Troubleshooting](/docs/reference/troubleshooting) lists each reason and its fix.

## When a job still waits

With no step after **Self-hosted**, a job [waits for a free machine](/docs/concepts/routing#when-every-machine-is-busy) when every one is busy.
