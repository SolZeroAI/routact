---
title: Fall back to GitHub-hosted runners when self-hosted runners are busy or offline
description: GitHub Actions has no built-in fallback for self-hosted runners. Route each job to your own runner when one is free, and to a GitHub-hosted runner when none is.
sidebar:
  label: Self-hosted fallback
head:
  - tag: title
    content: "Fall back to GitHub-hosted runners | Kinhin Relay"
---

GitHub Actions has no fallback for self-hosted runners. A job with `runs-on: self-hosted` waits until one of your runners is free. If the runner is offline, the job waits until GitHub cancels it after 24 hours.

This guide sends each job to your own runner when one is free, and to a GitHub-hosted runner when none is.

## 1. Add your runners

Sign in to the [dashboard](https://relay.kinhin.dev/login) with GitHub and install the Kinhin Relay GitHub App. Then add runners either way:

- **Runners you already have.** On the **Runners** page, choose **Add runners from GitHub** and pick them. Nothing changes on the runner's machine.
- **Any Mac or Linux computer.** Run `npx kinhin-relay connect` on it. It takes jobs while `connect` runs.

A connected computer only runs your own jobs until you run `kinhin-relay share anyone`.

## 2. Put a relay in front of the job

The relay picks the runner:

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

`machine` lists the labels your runner must have. `github` is the GitHub-hosted label to fall back to.

For jobs that run on a GitHub-hosted label today, `npx kinhin-relay init` writes this for you. For a job on `runs-on: self-hosted`, add it by hand. See [Move your workflows over](/docs/get-started/move-over).

## 3. Set the runner order

On the **Router** page, keep this order. It's the default for a new workspace:

1. **Self-hosted**
2. **GitHub-hosted**

Each job uses the first step that can take it now. See [Runner order](/docs/concepts/runner-order).

## What happens

- **A runner is free.** The job runs on it.
- **Every runner is busy, offline or paused.** The job goes to GitHub straight away.
- **A runner goes offline while it runs a job.** That job fails, the same as on any self-hosted runner. Turn on [automatic retries](/docs/concepts/routing#automatic-retries) and the Router re-runs it, so it routes again.

To take a machine out of use without cutting off a running job, [pause it](/docs/runners/self-hosted#pause) first.

## Fall back to a hosted provider instead

Add the provider to the runner order after **Self-hosted**, and name one of its labels on the relay, such as `depot: depot-ubuntu-24.04`. See [Hosted providers](/docs/runners/hosted).

## See where a job ran

The **Activity** page shows each job, the runner it got, and why each earlier step was skipped. See [How routing works](/docs/concepts/routing).

Jobs from public repos never run on your own runners.
