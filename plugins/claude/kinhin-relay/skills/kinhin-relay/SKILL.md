---
name: kinhin-relay
description: Set up and run Kinhin Relay from the command line. Use when the user wants to run their GitHub Actions jobs on their own Mac or Linux computer, sign a machine in, put it online or take it offline, pause it, share it with teammates, change its workspaces, size or isolate jobs on a Mac, turn on the Mac firewall, set up kinhin-relay.yml checks, or fix a machine that isn't taking jobs. Covers the `kinhin-relay` CLI (`npx kinhin-relay`).
license: Apache-2.0
---

# Kinhin Relay CLI

Kinhin Relay routes GitHub Actions jobs to the first free runner in a workspace's runner order: the user's own machines, hosted runner providers, or GitHub-hosted runners. The `kinhin-relay` CLI connects a Mac or Linux computer as one of those machines. Workflows stay on GitHub Actions, and a routed job falls back to its usual runner when no machine is free.

To route a repo's jobs (relay jobs and `runs-on`), use the `kinhin-relay-route-jobs` skill. To answer questions about runs, runners or usage, use `kinhin-relay-ci-insights`.

## How to work

- Use the CLI. Check `kinhin-relay <command> --help` for a flag you aren't sure of instead of guessing.
- Add `--json` where a command has it (`whoami`, `init`, `workspaces`) and read that instead of prose.
- Explain each step in a sentence before you run it.
- Machines only take jobs from private repos. Don't try to work around that.
- Leave sharing and workspaces to the user. Ask before `share anyone` or `workspaces add`.
- For details, fetch the docs as Markdown: any page under https://relay.kinhin.dev/docs with `.md` added.

## Install

macOS or Linux, x64 or ARM64, with Node.js 22 or newer. Windows isn't supported yet.

```sh
npm install --global kinhin-relay@latest
kinhin-relay --help
```

Or use `npx kinhin-relay@latest <command>` without installing.

## Sign the machine in

```sh
kinhin-relay whoami --json
```

- `status` `"ok"`: signed in. Tell the user the machine's name and workspaces.
- `status` `"signed_out"` or `"revoked"`: run `kinhin-relay login`.
- `status` `"unverified"`: the gateway couldn't be reached. Say so and try again.

```sh
kinhin-relay login
```

`login` prints a URL and a code, opens the browser, and waits (up to 30 minutes) while the user signs in with GitHub, installs the Kinhin Relay GitHub App if they haven't, and approves the machine. Give the user the URL and code before you wait. `login` exits once approved; it doesn't put the machine online.

A new machine only runs jobs the user started. If they want teammates' jobs on it too, run `kinhin-relay share anyone` (`share only-me` undoes it), or pass `--share` to `login`.

## Put the machine online

`kinhin-relay connect` is the on/off switch. While it runs, the machine takes jobs. Ctrl-C takes it offline, and jobs go back to their usual runners.

`connect` keeps running, so suggest the user start it in their own terminal, where it outlives your session. If you start it, run it in the background and tell the user it stops when your session ends.

`--concurrency <n>` sets how many jobs run at once (default 2 with 8+ CPU cores, else 1). `--name` and `--share` answer the first sign-in's questions. `--events` prints one JSON event per line on stdout (state, jobs, the sign-in code) and takes `pause` or `resume` on stdin, which is easier to follow from a background process than the log. Only one `connect` runs on a computer at a time.

## Isolated jobs on a Mac

On a Mac with Apple silicon, macOS 26 and Apple's `container` tool (started once with `container system start`), each job runs in its own Linux VM that can't see the user's files or reach their Mac or local network. Elsewhere jobs run on the machine itself, as the user who started `connect`. Flags:

- `--cpus <n>` and `--memory <gb>`: a fixed size for every job's VM.
- `--macos`: also take macOS jobs, which run on the Mac itself, not in a VM. Only for repos the user trusts.
- `--local-network`: let job VMs reach the Mac and local network.
- `--no-cache`: start each VM with no tool caches. By default each repo keeps npm, pip, Cargo and other caches in `~/.kinhin-relay/cache`; only default-branch jobs save to them, other jobs read them. Each repo also keeps its Docker images on a disk of its own; `--no-docker-cache` turns that off, `--docker-cache-gb` sizes it (10). Limits: `--cache-gb` (10 per repo), `--cache-total-gb` (30, Docker included), `--cache-days` (7 unused). `kinhin-relay cache` lists them, `kinhin-relay cache clear [owner/name]` clears them.
- `--image <image>`: start VMs from the user's own runner image.
- `--no-isolated`: run jobs on the Mac itself, where they can read the user's files.
- `--isolated`: fail instead of falling back when VMs aren't available.

`kinhin-relay firewall on` adds a block no job can remove (it asks for the user's password; `firewall off` removes it). Docs: https://relay.kinhin.dev/docs/runners/self-hosted.md

## Everyday commands

```sh
kinhin-relay pause              # stay connected, take no new jobs
kinhin-relay resume
kinhin-relay share              # show who can run jobs here
kinhin-relay workspaces --json  # which workspaces this machine takes jobs from
kinhin-relay workspaces add     # or remove; takes a name, slug or id
kinhin-relay history --json     # the jobs this machine ran, newest first
```

`kinhin-relay blacksmith connect` connects the user's Blacksmith organization so the dashboard shows its real usage. It opens their browser to approve an org token as a Blacksmith org admin, so ask before running it, and let the user run it in their own terminal if they're not at the computer. In the browser they approve it for the GitHub organization their workspace is on; a token for another organization is refused. It needs `kinhin-relay login` first. `--workspace <slug>` picks the workspace when they run more than one.

`kinhin-relay benchmark <provider>` evaluates a hosted provider, such as `depot` or `boat`, on one of the user's workflows: five runs from the default branch on that provider, compared with the workflow's recent runs. It's the dashboard's Evaluate page, so the user can watch it there too. The runs bill to the user's provider account, so ask before starting one. In a clone it uses that repo; pass `--workflow ci.yml` (and `--repo OWNER/NAME`, `--vcpus N`, `--workspace <slug>` when needed). When the workflow doesn't go through a relay on the default branch, run it in a clone of the repo: it routes the workflow on a branch named `kinhin-relay/benchmark-<provider>`, adds a push trigger for that branch, pushes it, and runs the evaluation from that push, so the default branch doesn't change. Pushing changes to workflow files over HTTPS needs a GitHub sign-in with the `workflow` scope. For an agent, `--yes --detach --json` starts it and prints `{id, url, branch}`, and `kinhin-relay benchmark watch <id> --json` waits and prints the result. Once it's over, delete the branch with `git push origin --delete <branch>`. Exit code 3 means the user has a step to do first, such as installing the provider's GitHub App or adding `workflow_dispatch` to a workflow the default branch already routes; the output says which. `kinhin-relay benchmark list` and `kinhin-relay benchmark stop <id>` list and stop evaluations. It needs `kinhin-relay login` first, and only workspace owners and admins can start one. `kinhin-relay eval` is its old name and still works.

`kinhin-relay feedback "…"` sends a message to the Kinhin Relay team from the machine's account (`--category bug|confusing|feature_request|other`, `--file PATH`, `--anonymous` to leave out their name and email). Show the user what you'll send and ask first, since by default it goes out with their name and email.

## Optimized checks

A `kinhin-relay.yml` file at `.github/kinhin-relay.yml` or the repo root turns on a PR title check and linters for every pull request, with no workflow and no runner. It's read from the default branch.

```yaml
checks:
  pr-title: true
  pr-description: true
  lint: [oxlint, typos]
```

`pr-title` and `pr-description` work in every repo. `lint` is in preview for some organizations and needs the Kinhin Relay Checks App.

When you set up a repo (routing its jobs, or any CI change), offer `pr-title` and `pr-description` if it has no `kinhin-relay.yml` yet; suggest `pr-title` only if its commits already follow Conventional Commits. Suggest only linters the repo already uses or would pass. Docs: https://relay.kinhin.dev/docs/reference/repo-config.md

When a run on a pull request fails a test, the GitHub App posts one comment listing the failing tests with log links and edits it as runs finish. It's on by default; `comments: { failing-tests: false }` in the same file turns it off. Docs: https://relay.kinhin.dev/docs/reference/repo-config.md#commentsfailing-tests

The same file's `retry: true` (or `false`) turns automatic retries on or off for the repo: the Router re-runs a job whose runner failed it, never one whose own steps failed. Docs: https://relay.kinhin.dev/docs/concepts/routing.md#automatic-retries

## When something's wrong

Fetch https://relay.kinhin.dev/docs/reference/troubleshooting.md and match the error. For why one job ran where it did, use `kinhin-relay-ci-insights` or the job's **Show why** on the dashboard's Activity page. On a Mac, `~/.kinhin-relay/isolated.log` has VM details with no job output or credentials.
