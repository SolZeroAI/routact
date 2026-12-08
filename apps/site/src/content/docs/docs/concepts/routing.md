---
title: Routing
description: How a GitHub Actions job opts in to routing, and how the relay picks its runner.
sidebar:
  label: How routing works
---

A job opts in to routing with a relay job. The relay names the runners the job may use, and gets one of them back.

## The relay job

```yaml
jobs:
  relay-test:
    uses: RabinApps/kinhin-relay-actions/.github/workflows/relay.yml@v1
    with:
      machine: macOS, ARM64
      github: macos-latest

  test:
    needs: relay-test
    runs-on: ${{ needs.relay-test.outputs.runner }}
    steps: ...
```

Tell the relay what the job needs with `os`, `arch` and `cpus`, such as `os: linux` and `cpus: 4`. Every provider in your runner order can then take the job, each with its smallest runner that fits, and a machine fits when it has the OS and enough cores.

To use a specific runner instead, the relay takes one input per provider:

- **`machine`**: labels a self-hosted machine must have, all of them. `self-hosted` accepts any machine.
- **`github`**: a GitHub-hosted label, such as `ubuntu-latest`.
- **A hosted provider's input**, such as `depot` or `blacksmith`: one of that provider's labels, such as `depot-ubuntu-24.04`. See [Hosted providers](/docs/runners/hosted).

With only these inputs, the job runs only on the providers you name. Set one to `auto`, such as `blacksmith: auto`, to pick the job's size on the Router page instead of in the file. See [relay.yml inputs](/docs/reference/relay-inputs) for the details.

## What happens on a push

1. The relay job is queued on GitHub with `runs-on: kinhin-relay`.
2. GitHub tells Kinhin Relay, which answers the relay itself. It runs no steps and bills no minutes. This takes about a second.
3. The relay goes down your workspace's [runner order](/docs/concepts/runner-order) from the top. It skips any provider the job didn't name, and picks the first one that can take the job now.
4. The relay finishes with a `runner` output: a one-time label for a machine, or the job's own label for a hosted provider.
5. Your job runs on that label. A machine gets a fresh one-job runner for it.

If your machines are busy and nothing else fits, the job waits for one. See [When every machine is busy](#when-every-machine-is-busy). If nothing fits at all, the relay fails with the reason and the job doesn't start. See [When nothing fits](#when-nothing-fits).

## Which machine

The self-hosted step takes a machine that is online, idle, not paused, has every `machine` label, and is shared with whoever started the job. Your own machines come first for your jobs. A machine takes jobs while it has a free slot (see [Jobs at once](/docs/runners/self-hosted#jobs-at-once)).

## Rules that always apply

- **Public repos never run on machines.** The self-hosted step is skipped for them.
- **A provider missing from the runner order is never used**, even if the relay names it.
- **One relay routes one job.** If two jobs or a matrix share one relay's output, only the first runs. Give each job its own relay.

## When a provider stops picking up jobs

If a hosted provider's runner type leaves 3 jobs in a row waiting 10 minutes with no runner, the Router skips it and sends jobs to the next step instead. This covers outages, network trouble, and an account that hit its spend cap. A job that runs and fails doesn't count.

After 10 minutes, the Router sends one job back to try it. If a runner picks it up, the runner type is back in use. If not, the Router waits twice as long before the next try, up to an hour.

The Router page shows each runner type it's skipping, with a **Try again now** button for owners and admins. When no other step can take a job, the Router still sends it to the skipped runner type rather than failing the relay.

### When a machine keeps failing jobs in setup

A self-hosted machine can stay online and idle while every job it takes fails in GitHub's **Set up job** step, for example when its disk is full. The Router watches for that on your connected machines and on runners you added from GitHub.

If a job fails because the machine ran out of disk, the Router skips the machine right away. Any other setup failure counts after 3 in a row. Jobs then go to the next step in your runner order. The same timer applies: one job goes back to try it after 10 minutes, and the wait doubles up to an hour. A job that gets past setup puts the machine back in use. Once you've fixed the machine, **Try again now** on the Runners page sends it the next job without waiting for the timer.

While a machine is skipped, it shows under **Needs attention** on the Runners page, and the workspace's owners and admins get an email. They get up to two reminders over the next week while it stays skipped. Turn these emails off under **Runner problems** in Account settings › Email. See [Email alerts](/docs/dashboard/alerts) for the others.

Machines you connect with the CLI or the Mac app also report their free disk. When one has less than 5 GB left, it shows under **Needs attention** before jobs start failing.

**Re-run failed jobs** on GitHub reuses the earlier pick, so a job that went to a runner you added from GitHub goes straight back to it. If it fails setup there again while the Router skips that runner, Kinhin Relay re-runs the relay once the run finishes, so the job picks another runner. This happens whether or not automatic retries are on.

When no other step can take a job, the Router still sends it to the machine rather than failing the relay. Jobs whose `runs-on` names the machine directly don't go through the Router, so free up the machine's disk to get those running again.

### When a provider can't see the repo

A hosted provider only runs jobs from repos its GitHub App can access. If its app is installed on **Selected repositories** without this repo, a job sent there would wait with nothing to pick it up.

If a hosted provider doesn't pick a job up within a minute, the Router ends the job with a message that names the provider. Once the run finishes, it re-runs the relay, so the job goes to the next step in your runner order. The Activity page shows each of these retries.

The Router then skips that provider for that repo until a later job tries it and a runner picks it up. A provider that has already run jobs in the repo gets up to 10 minutes before the Router moves the job.

The Router also skips Blacksmith and Groundbox for an organization that hasn't installed their GitHub App.

To fix it, give the provider's GitHub App access to the repo in your GitHub settings.

Skipping is on by default. To keep sending jobs to providers and machines however they've been doing, turn off **Skip runners that stop picking up jobs** under **Settings** on the Router page.

## When every machine is busy

If every machine that fits is busy and no later step in your runner order can take the job, the job waits for a free slot instead of failing. The relay passes, and the job shows as queued on GitHub until a machine has room. Jobs get free slots in the order they started waiting.

A waiting job runs as soon as a slot frees, on whichever fitting machine frees first. Cancelling the run takes it out of line, and GitHub cancels a job that waits more than 24 hours.

If the machine a job was sent to goes offline before the job starts, or its runner fails to start, the job goes back in line. A machine that stays offline for a minute counts as gone.

If no machine that fits comes back within 5 minutes, or the job's runner fails to start three times, the job fails with the reason instead of waiting 24 hours. With [automatic retries](#automatic-retries) on, the Router re-runs it and routes it again.

To send jobs elsewhere instead of waiting, add a step after your machines, such as `github` or a hosted provider.

## When nothing fits

The relay fails straight away with one line that names why each provider couldn't take the job, starting with the one you can act on, such as:

> No runner available: no self-hosted machine is online and idle; `github` isn't set on this relay.

The relay's log and the run's summary page show the same line, with a link to the dashboard page that fixes it. On a pull request, a **Kinhin Relay: couldn't route** check shows the reason too.

The job that needs the relay doesn't start. Re-run it once a machine is back, or add a fallback: give the relay a `github` label and keep GitHub-hosted in the runner order.

## When a machine goes away mid-job

Routing happens before a job starts. If you stop `kinhin-relay connect` or the machine sleeps while a job is running, that job fails, the same as on any self-hosted runner. Turn on [automatic retries](#automatic-retries) to have the Router re-run it, or see [Re-running a job](#re-running-a-job).

To take a machine out of rotation without cutting off a running job, [pause it](/docs/runners/self-hosted#pause) first.

## Re-running a job

**Re-run all jobs** runs the relay again, so the job routes from the top of your runner order.

**Re-run failed jobs** keeps the relay's earlier answer, so where the job goes depends on the runner it had:

| The job ran on             | A re-run goes to                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------- |
| A connected machine        | The same machine if it's free, else another machine that fits the job, else it waits for one          |
| A runner added from GitHub | The same runner, unless it's [skipped for failing setup](#when-a-machine-keeps-failing-jobs-in-setup) |
| GitHub-hosted              | GitHub-hosted, with the same label                                                                    |
| A hosted provider          | The same provider, with the same label                                                                |

To move a failed job to a different provider, use **Re-run all jobs**.

## Automatic retries

The Router can re-run a job that failed because of its runner rather than its own steps. A job counts when:

- Its runner never started its steps.
- The connected machine running it went offline.
- GitHub lost touch with its runner.
- Its machine ran out of disk. This retry always goes to a different runner first, whatever **Send the retry to** says.

A job whose own steps failed isn't retried, unless [AI](/docs/dashboard/ai) is on and sure the failure is flaky, like a timeout. GitHub only re-runs jobs once the whole run has finished, so the retry starts then. The Router re-runs the relay with it, so the retry routes again.

Turn this on with **Retry jobs when their runner fails** under **Settings** on the Router page. Owners and admins can choose:

- **Send the retry to**: any runner, the same runner first, or a different runner first. When nothing else can take a retry meant for a different runner, it goes back to the one it failed on.
- **Retries per run**: 1 or 2.

A repo can turn retries on or off for itself with [`retry`](/docs/reference/repo-config#retry) in its `kinhin-relay.yml`. Each retry shows on the Activity page with the reason. Runs with more than one relay aren't retried yet.

## When Kinhin Relay can't answer

If the GitHub App isn't installed on the repo's owner, or Kinhin Relay can't be reached, the relay job stays queued until GitHub gives up on it. It doesn't fall back on its own, because only Kinhin Relay can answer a relay. See [Troubleshooting](/docs/reference/troubleshooting).

## See why a job ran where it did

The dashboard's **Activity** page shows each routed job, the runner it got, and every step that was skipped with the reason. See [Activity and history](/docs/dashboard/activity).
