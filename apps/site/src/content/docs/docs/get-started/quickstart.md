---
title: Quickstart
description: Go from sign-up to a green GitHub Actions job on your own machine.
---

You need a private GitHub repository, and a Mac or Linux computer with Node.js 22 or newer.

## 1. Connect your machine

In a terminal on the computer you want CI on, run:

```sh
npx kinhin-relay connect
```

The first run shows a code and opens the dashboard. Continue with GitHub to sign up and install the [Kinhin Relay GitHub App](https://github.com/apps/kinhin-relay) on your organization or personal account in one trip. The install is your workspace. Then check the code matches and approve the machine.

Leave `connect` running. While it runs, the machine is online and takes jobs. Ctrl-C takes it offline.

:::tip[On a Mac?]
Use [Kinhin Relay for Mac](/docs/get-started/mac-app) instead of a terminal: turn it on from the menu bar and sign in the same way.
:::

## 2. Route a job

In another terminal, inside a checkout of your repository, run:

```sh
npx kinhin-relay init
```

`init` lists the repo's jobs and lets you pick which to route. For each one it adds a relay job in front and points the job's `runs-on` at the relay's answer. The relay gets what the job needs, such as Linux, so any runner in your order can take it. `init` only edits `.github/workflows/` and never commits. See [Move your workflows over](/docs/get-started/move-over) for what it changes and what it skips.

:::tip
If you run `connect` inside the repository, it offers to do this step for you.
:::

## 3. Push and watch

Commit the change and push. In the workflow run on GitHub you'll see `relay-<job> / Kinhin Relay` finish in about a second, then your job start. The terminal running `connect` shows the job as it runs.

Open **Activity** in the [dashboard](https://relay.kinhin.dev/login) to see where the job ran and why. Stop `connect`, push again, and the same job runs on GitHub instead.

## Next

- [Runner order](/docs/concepts/runner-order): choose what's tried first.
- [Use your laptop as a GitHub Actions runner](/docs/guides/laptop-ci): the full laptop setup.
- [Set up with an agent](/docs/get-started/agents): let a coding agent do all of this.
