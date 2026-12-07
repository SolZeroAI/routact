---
title: Install the CLI
description: Getting the kinhin-relay CLI onto a machine, and signing it in.
sidebar:
  label: Install
---

The `kinhin-relay` CLI connects a machine to your workspaces and routes a repo's jobs. It runs on macOS and Linux with Node.js 22 or newer. Windows isn't supported yet.

## Install

Run it with `npx`, with nothing to install:

```sh
npx kinhin-relay connect
```

Or install it globally:

```sh
npm install --global kinhin-relay
kinhin-relay --help
```

:::tip[On a Mac?]
[Kinhin Relay for Mac](/docs/get-started/mac-app) does the same from the menu bar, with the CLI built in.
:::

## Sign in

There are two ways to sign a machine in. Both open the dashboard, where you sign in with GitHub and name the machine. There's no workspace to pick: the machine is in all of yours.

- **`kinhin-relay connect`** signs in and puts the machine online in one go. Use this on a machine you'll run jobs on now.
- **`kinhin-relay login`** signs in and exits, without putting the machine online. Coding agents use this, since they can't keep `connect` running after their session ends.

Check who the machine is signed in as with `kinhin-relay whoami`.

## Keep it running

`connect` is the on/off switch. Leave it open in a terminal tab while you want the machine to take jobs. It reconnects on its own if the network drops.

To stop taking new jobs without going offline, run `kinhin-relay pause`, or press `p` in the `connect` terminal. `kinhin-relay resume` undoes it.

## Update

`npx kinhin-relay` always fetches the latest version. For a global install, run `npm install --global kinhin-relay@latest`.

`connect` installs GitHub's latest runner each time it starts. GitHub stops sending jobs to a runner about 30 days after a newer one comes out, so restart `connect` now and then if you leave it open for weeks. The Runners page says when a machine's runner needs an update.

See the [CLI reference](/docs/reference/cli) for every command and flag.
