---
title: FAQ
description: Common questions about Kinhin Relay.
---

## Is Kinhin Relay free?

Yes. It's open source, and the core routing will stay that way. We plan to add a paid tier later for advanced management, aimed at larger teams. Nothing you set up now will need to change.

## Do I pay Kinhin Relay for runner minutes?

No. Your machines are yours, and hosted providers bill you directly under your own accounts. A routed job only gets a label.

## Do relay jobs use minutes?

No. A relay job finishes in about a second, without a runner. Optimized checks don't use minutes either.

## Does it work with my existing GitHub Actions workflows?

Yes. Each routed job gets a relay job in front of it and a `runs-on` that reads its answer. Steps, check names and logs stay the same. See [GitHub Actions](/docs/get-started/github-actions).

## Do caches carry over when a job switches providers?

No. Each runner keeps its own caches, and they work as they do today. The relay only picks where a job runs. It doesn't share caches between runners or weigh them when it picks.

- **`actions/cache`** saves to GitHub, so GitHub-hosted runners and your own machines can all restore it. Some hosted providers keep it on their own storage instead, and those caches stay with that provider.
- **A Mac with Apple silicon** runs each job in a fresh VM, but each repo keeps its tool caches, such as npm's or Cargo's, and its Docker images on the Mac between jobs. Only jobs from the default branch save to them. See [Tool caches](/docs/runners/self-hosted#tool-caches).
- **Linux machines and Intel Macs** start each job in a clean work folder, but caches in your home folder, such as npm's or Cargo's, stay between jobs.

A job that moves to a different runner may start with a cold cache. To keep it warm, keep the job on one provider with [Try first](/docs/reference/relay-inputs#auto-sizes).

## What happens when every runner is busy?

The job goes to the next step in your runner order. If no later step can take it, it waits for a free slot on your machines instead of failing. See [When every machine is busy](/docs/concepts/routing#when-every-machine-is-busy).

## Can I change a job's runner size without a commit?

Yes. Pick the job's size on the Router page, such as 4 vCPU instead of 2, and the next run uses it on whichever provider takes the job. See [Auto sizes](/docs/reference/relay-inputs#auto-sizes).

## What happens when my laptop is closed?

Jobs go to the next step in your runner order, usually GitHub-hosted, with nothing to change. A job that was running when it closed stops. Re-run it and it routes again (see [Re-running a job](/docs/concepts/routing#re-running-a-job)), or turn on [automatic retries](/docs/concepts/routing#automatic-retries) to have the Router re-run it for you.

## Do I need to keep a terminal open?

On a Mac, no: [Kinhin Relay for Mac](/docs/get-started/mac-app) keeps it online from the menu bar. Elsewhere, `kinhin-relay connect` is the on/off switch, and the machine takes jobs while it runs.

## Can a job read the files on my computer?

On a Mac with Apple silicon, no. Each job runs in its own Linux VM that sees none of your files. On Linux and Intel Macs a job runs as you, like on any self-hosted runner, so route jobs only from repos you trust. See [Security](/docs/reference/security).

## Does it work with public repositories?

Public repos can use relays to choose between hosted providers, and optimized checks. Their jobs never run on your machines.

## Does it work on Windows?

Not yet. Machines can be macOS or Linux, on x64 or ARM64.

## Can I use it with GitHub Enterprise Server?

Not yet. It works with organizations and personal accounts on github.com.

## Can a job run on several machines at once, like a matrix?

Not through one relay. Each relay routes one job, so matrix jobs aren't routed. Give separate jobs their own relays.

## Can my teammates' jobs run on my laptop?

Only if you share it with **anyone**. A new machine only runs jobs you started.

## Does Kinhin Relay see my code or secrets?

No. Jobs on your machines use GitHub's own runner, which talks to GitHub directly. See [Data and privacy](/docs/reference/privacy).

## Can I run Kinhin Relay myself?

The code is on [GitHub](https://github.com/RabinApps/kinhin-relay). The hosted service at relay.kinhin.dev is the supported way to use it today.

## What providers does it support?

It routes to your own machines, existing self-hosted runners, GitHub-hosted runners, and hosted providers such as Blacksmith, Depot and Namespace. See [Providers](/docs/runners/providers).
