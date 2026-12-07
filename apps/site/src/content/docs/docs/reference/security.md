---
title: Security
description: What Kinhin Relay can and can't do with your code and machines.
---

## What runs on your machine

A routed job runs in `actions/runner`, GitHub's official runner. The runner talks to GitHub directly for the job's code, secrets and logs. None of it passes through Kinhin Relay.

## Isolated jobs

On a Mac with Apple silicon, each job runs in its own Linux VM. In the VM, a job:

- Sees none of your files, and not the machine's token.
- Starts clean, apart from its repo's tool caches and Docker images. Nothing else an earlier job left behind is there, and the VM is deleted when the job ends. Only jobs from the repo's default branch can save to its caches. Other jobs, such as pull requests, read them, or a copy of them, and anything they change goes away with the VM. See [Tool caches](/docs/runners/self-hosted#tool-caches).
- Can't reach other jobs running on the Mac at the same time. Each job slot has its own network, and Apple's container tool keeps networks apart.
- Reaches the internet, but not your Mac or your local network. `--local-network` turns this off. A job that sets out to remove this block can, through Docker. Run `kinhin-relay firewall on` once to add a firewall on the Mac that no job can remove.

This needs Apple's container tool. Until it's installed, jobs run on the Mac itself, and `connect` says so when it starts. See [Isolated jobs on a Mac](/docs/runners/self-hosted#isolated-jobs-on-a-mac).

## Jobs on the machine itself

On Linux and Intel Macs, with `--no-isolated`, and for macOS jobs with `--macos`, a job runs on the machine as the user who started `kinhin-relay connect`. It isn't sandboxed. Like any self-hosted runner, it can read and write what that user can, including files in your home folder. So:

- Route jobs only from repos you trust to run on that machine.
- For a shared or always-on machine, run `connect` as a separate user.
- Keep deploy jobs, which carry production secrets, off machines unless you mean to. `init` skips them for this reason.

## One job per runner

Each job gets a fresh runner registered for that job alone, and removed when it ends. There's no long-lived runner registration to steal. The terminal shows which repo each job comes from.

## Public repositories

Machines never take a public repo's jobs. Anyone can open a pull request to a public repo, and that would let them run code on your machine. Public repos can still use relays to choose between hosted providers.

## Who can send jobs to a machine

- **Only me** (the default, a personal runner): only jobs you started. A teammate's re-run of your run counts too: it runs the same commit and workflow you started.
- **Anyone** (a shared runner): any job in the workspace, from a repo the machine's owner can open on GitHub. Sharing never gives a machine code its owner couldn't already see.

## Machine tokens

Each machine signs in with its own token, which changes every time `connect` comes online. If someone else signs in with it, the person who approved the machine gets an email.

Removing a machine in the dashboard revokes its token straight away.

## The GitHub App

The App can't read your code, apart from `kinhin-relay.yml`. It reads a job's log only to show you why a failed job failed, or to send it to your own endpoint or bucket when you turn on [job logs](/docs/dashboard/telemetry#job-logs) or a [log archive](/docs/dashboard/telemetry#log-archive), and never stores it. See [GitHub App](/docs/reference/github-app) for every permission and why.

## Relay jobs

Kinhin Relay answers a relay job the way a runner would, so GitHub hands it that job's `GITHUB_TOKEN`. From relay.yml 1.2.1, which `@v1` follows, the relay job sets `permissions: {}` and `cache-mode: none`: its token has no scopes and can't read or write your Actions cache. Kinhin Relay uses only the job's runtime token, to report the pick and the job's log.

When a hosted provider never picks up a job routed to it, Kinhin Relay claims that job on the provider's label and fails it with the reason, so the relay can pick again. GitHub sends a claimed job its secrets and token, so Kinhin Relay receives them for that job. It doesn't run the job's steps, and doesn't store the secrets or token.

## Report a vulnerability

Email [security@relayrunner.app](mailto:security@relayrunner.app).
