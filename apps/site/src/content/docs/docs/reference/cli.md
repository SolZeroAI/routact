---
title: CLI
description: Every kinhin-relay command and flag.
---

The `kinhin-relay` CLI runs on macOS and Linux with Node.js 22 or newer. Run it with `npx kinhin-relay <command>`, or install it with `npm install --global kinhin-relay`. See [Install](/docs/get-started/install). On a Mac, [Kinhin Relay for Mac](/docs/get-started/mac-app) runs `connect` for you from the menu bar.

## `connect`

```sh
kinhin-relay connect
```

Puts this machine online and runs the jobs it's sent until you stop it. The first run signs the machine in. Ctrl-C takes it offline, and a job that's running stops with it. Press `p` to pause or resume.

On a Mac with Apple silicon and Apple's container tool, each job runs in its own Linux VM. Elsewhere jobs run on the machine itself. While `connect` stays open, it switches to newer GitHub runners between jobs.

Run inside a repo with no routed jobs, it offers to route them, the same as `init`.

| Flag                      | What it does                                                                 |
| ------------------------- | ---------------------------------------------------------------------------- |
| `--name <name>`           | The machine's name. Defaults to the computer's name.                         |
| `--share only-me\|anyone` | Who can run jobs on this machine.                                            |
| `--concurrency <n>`       | How many jobs to run at once. Defaults to 2 with 8+ CPU cores, else 1.       |
| `--macos`                 | Also take macOS jobs, which run on the Mac itself. Linux jobs stay in VMs.   |
| `--cpus <n>`              | CPUs for each job's VM. Defaults to an even share of the Mac's cores.        |
| `--memory <gb>`           | Memory for each job's VM. Defaults to an even share of half the Mac's.       |
| `--image <image>`         | Your own runner image for the VMs, used with the tools it has.               |
| `--local-network`         | Let jobs in VMs reach your Mac and your local network.                       |
| `--no-cache`              | Start each job's VM with no tool caches from earlier jobs.                   |
| `--cache-gb <gb>`         | Clear a repo's tool cache when it passes this size. Defaults to 10.          |
| `--cache-total-gb <gb>`   | Clear the least recently used caches past this total. Defaults to 30.        |
| `--cache-days <n>`        | Clear a repo's cache after this many days unused. Defaults to 7.             |
| `--no-docker-cache`       | Start Docker empty in each job's VM, with no images from earlier jobs.       |
| `--docker-cache-gb <gb>`  | The size of each repo's Docker disk. Defaults to 10.                         |
| `--no-isolated`           | Run jobs on the Mac itself, where they can read your files.                  |
| `--isolated`              | Stop with an error when jobs can't run in VMs, where the default falls back. |
| `--events`                | For apps that run `connect`. See [Events](#events).                          |

The VM flags apply to Macs with Apple silicon. See [Isolated jobs on a Mac](/docs/runners/self-hosted#isolated-jobs-on-a-mac).

Only one `connect` runs on a computer at a time. A second one stops and says so.

### Events

With `--events`, `connect` writes one JSON object per line to stdout and nothing else; what it would print for you goes to stderr. Send `pause` or `resume` on stdin, one per line. To go offline as Ctrl-C does, start it in its own process group and send that group SIGINT. Closing stdin also takes it offline.

```json
{
  "v": 1,
  "at": "2026-11-16T18:00:00.000Z",
  "type": "state",
  "link": "online",
  "paused": false,
  "jobs": [],
  "waiting": 1,
  "queue": [{ "repo": "acme/app", "since": 1763481600000 }],
  "spilled": [],
  "slots": 2
}
```

Event types:

- `sign-in`: the page and code to approve.
- `machine`, `state`, `offline` and `error`.
- `job-repo`, `job-result` and `job-end`, which is the job's line in [`history`](#history).
- The connection's own: `connecting`, `connected`, `disconnected`, `run`, `job`, `paused` and `waiting`.

A `state` event has:

- `waiting`: how many jobs are queued for a slot on this machine. It's also an event of its own.
- `queue`: the longest-waiting of them, each with its repo, `since` in ms, and the job's name and workflow once GitHub has said which job it is.
- `spilled`: when jobs in the last hour went to another runner because every slot was busy.
- `slots`: how many jobs the machine runs at once.

A `run` event carries `job` when the job is known: its name, workflow, repo, GitHub link and `typicalMs`, how long it usually takes on this machine.

## `login`

```sh
kinhin-relay login
```

Signs this machine in and exits, without putting it online. For agents and scripts. Takes `--name` and `--share` like `connect`.

## `whoami`

```sh
kinhin-relay whoami [--json]
```

Shows the machine, the workspaces it's in, who enrolled it, its sharing setting and whether it's online.

## `init`

```sh
kinhin-relay init [--plan] [--apply <jobs>] [--exact] [--allow-deploy <jobs>] [--json]
```

Routes a repo's jobs through Kinhin Relay. Run it inside a checkout. See [Move your workflows over](/docs/get-started/move-over).

| Flag                    | What it does                                                                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--plan`                | List the jobs and what would happen. Changes nothing.                                                                                                                              |
| `--apply <jobs>`        | Route these jobs without prompting: ids (`test`), `file:id` (`ci.yml:test`), or `all`.                                                                                             |
| `--exact`               | Keep each job's label under its provider's input instead of writing its [shape](/docs/reference/relay-inputs#what-the-job-needs), so only that provider and your machines take it. |
| `--allow-deploy <jobs>` | Route these jobs even though they look like deploy jobs. The machine gets their secrets and cloud access.                                                                          |
| `--json`                | Print the result as JSON.                                                                                                                                                          |

## `pause` and `resume`

```sh
kinhin-relay pause
kinhin-relay resume
```

Stops new jobs reaching this machine while it stays connected, and lets them through again. A running job finishes.

## `share`

```sh
kinhin-relay share               # show the current setting
kinhin-relay share only-me       # only jobs you started
kinhin-relay share anyone        # any job in the workspace
```

## `workspaces`

```sh
kinhin-relay workspaces                # which workspaces this machine runs jobs in
kinhin-relay workspaces add acme       # run jobs from Acme here too
kinhin-relay workspaces remove acme    # stop running Acme's jobs here
```

You pick the machine's workspaces when you approve it, and this command changes them later. `add` and `remove` take a workspace's name, slug or id, or show a list to pick from when you leave it out. Adding a workspace while sharing is `anyone` warns that anyone who can push to its private repos can run jobs on the machine.

## `history`

```sh
kinhin-relay history              # the last 20 jobs this machine ran
kinhin-relay history --limit 50
kinhin-relay history --json
```

Lists the jobs `connect` ran on this machine, newest first, with each one's result and how long it took. They're kept in `~/.kinhin-relay/history.jsonl`, the newest 500 at least. `~/.kinhin-relay/totals.json` counts the older jobs trimmed off it, and the Mac app reads both for its lifetime totals.

## `benchmark`

```sh
kinhin-relay benchmark depot                                  # in a clone: pick a workflow and a size, then start
kinhin-relay benchmark depot --workflow ci.yml --vcpus 8      # skip the questions you've answered
kinhin-relay benchmark depot --workflow ci.yml --yes --json   # for scripts and CI
kinhin-relay benchmark watch                                  # follow the one running now
kinhin-relay benchmark list --provider depot                  # the last 30 days
kinhin-relay benchmark stop <id>
```

Evaluates a hosted provider on one of your workflows. It runs the whole workflow five times on that provider, on the same commit from the default branch (a cold cache first, then warm), and compares it with the workflow's last 20 passing runs. The runs bill to your account with the provider.

It's the same evaluation as the provider's Evaluate page in the dashboard. The command prints a link where you can follow it, and `benchmark watch` follows one you started in the dashboard. `kinhin-relay eval`, its old name, still works.

In a clone, the command uses that repo and the workspace on its GitHub account. `--repo` and `--workspace` pick others. It asks which machine size to run on, from the provider's sizes, with 4 vCPU picked to start with as in the dashboard. `--vcpus` skips the question. Before it starts, it may give you a step to do:

- **Install the provider's GitHub App.** On an organization, the command waits until the App is there. On a personal account, you confirm it yourself.
- **Route the workflow** with `kinhin-relay init`, if its jobs don't go through a relay.
- **Add `workflow_dispatch`** to the workflow. The command shows the line to add, and starts after the next push to the default branch.

When it finishes, it charts time and cost against today's runs, for the whole run and for each job. The solid part of each bar is the provider, the faded rest is what it saved, and a hatched end is what it added.

While it runs, `s` stops it and keeps the runs that finished, `o` opens it in the dashboard, and Ctrl-C leaves it running. Only workspace owners and admins can start or stop one. If this computer isn't signed in, the command signs you in first. An evaluation only sees runs from after the Kinhin Relay GitHub App was installed, so in a new account, route a workflow and push before evaluating it.

| Exit code | When                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 0         | All five runs passed, you stopped it after at least one passed, or `--detach` started it                                       |
| 1         | A run failed, or GitHub or Kinhin Relay refused it                                                                             |
| 2         | Bad flags, or `--yes` is missing off a terminal                                                                                |
| 3         | You have a step to do first: install the provider's app, route the workflow, add `workflow_dispatch`, or ask an owner or admin |
| 130       | Ctrl-C. The evaluation keeps running                                                                                           |

## `blacksmith`

```sh
kinhin-relay blacksmith connect
kinhin-relay blacksmith connect --workspace acme   # when you run more than one workspace
```

Connects your Blacksmith organization so Settings › Providers shows its real usage: billable minutes and cost per day, and each job's billable minutes. You must own or administer the workspace, and the computer must be signed in (`kinhin-relay login`).

The command runs `blacksmith org-token create`, which opens your browser. Approve it as an admin of the Blacksmith organization, for the GitHub organization your workspace is on. A token for any other organization is refused.

Only the token goes to Kinhin Relay, where it's stored encrypted. The command never reads Blacksmith's saved credentials. If Blacksmith's CLI isn't installed, the command offers to download it into `~/.kinhin-relay/bin`, checked against the SHA-256 Blacksmith publishes (`--yes` skips the question).

To disconnect, remove the connection in Settings › Providers, then revoke the token with `blacksmith org-token revoke <id>`.

## `feedback`

```sh
kinhin-relay feedback "The Jobs window doesn't show yesterday's jobs"
kinhin-relay feedback --category bug --file report.txt
kinhin-relay feedback --anonymous "The menu icon stays faded"
```

Sends a message to the Kinhin Relay team with your name and email, so we can reply. `--anonymous` sends it without them. `--category` is `bug`, `confusing`, `feature_request` or `other` (the default). Anything that looks like a token or password is replaced before it's stored. The Mac app sends crash reports this way, after you've seen what's in them, and anonymously unless you choose to include your name and email.

## `cache`

```sh
kinhin-relay cache              # each repo's caches and their size
kinhin-relay cache clear        # clear them all
kinhin-relay cache clear acme/app
kinhin-relay cache --json
```

Shows or clears the [tool caches](/docs/runners/self-hosted#tool-caches) that jobs in VMs keep for each repo on a Mac.

## `firewall`

```sh
kinhin-relay firewall        # show whether it's on
kinhin-relay firewall on     # asks for your password
kinhin-relay firewall off
```

Turns on a firewall on your Mac for [isolated jobs](/docs/runners/self-hosted#isolated-jobs-on-a-mac). Job VMs can reach the internet, not your Mac or your local network, and no job can remove it. It stays on after a restart.

See the [changelog](/docs/changelog) for what's new.
