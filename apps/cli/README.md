# Kinhin Relay CLI

Connects a machine to the Kinhin Relay gateway so it can run GitHub Actions jobs
in your workspaces. It's published to npm as
[`kinhin-relay`](https://www.npmjs.com/package/kinhin-relay) and needs Node.js 22
or newer on macOS or Linux (x64 or ARM64).

```sh
npm install --global kinhin-relay   # or use npx kinhin-relay
```

Machines only take jobs from private repositories. To opt jobs in, see the
[root README](../../README.md#how-it-works) or
[docs/agent-install.md](../../docs/agent-install.md). To teach your coding
agent the CLI, see the [agent skills](../../skills).

## `kinhin-relay connect`

```sh
npx kinhin-relay connect
```

The first run signs you in: it shows a code and opens the dashboard, where you
name this machine and approve. The machine is yours, and it's in every workspace
you're a member of (one per GitHub account or org Kinhin Relay is installed on),
so there's no workspace to pick. `connect` prints which ones it's in. If you
aren't in one yet, say because you skipped the install or an org owner hasn't
accepted your install request, it says so and links to the install. The
machine can still go online, and it takes jobs once you're in a workspace. The machine token is
saved to `~/.kinhin-relay/machine.json` (mode 0600); later runs reuse it. The
gateway sends a new token every time `connect` comes online and the old one
stops working, so a copy of `machine.json` from a backup or a synced dotfiles
folder can't sign in as the machine.

While it runs, the machine is online: it keeps a WebSocket open to the gateway,
runs the jobs it's sent and prints what happens, including the
repo each job is from. It reconnects on its own if the connection drops. Ctrl-C
takes it offline; a job that's running stops with it. Press `p` to pause or
resume it without going offline (see `kinhin-relay pause`). The terminal tab's
title shows the machine and what it's doing, such as
`Kinhin Relay · M3P0 · Waiting for jobs`.

`connect` installs the latest GitHub runner when it starts. While it stays
open, it checks for a newer one every 6 hours, waiting until no job is running,
or going ahead after a busy day. New jobs run on the new runner, and a job
that's already running finishes on the one it started with. GitHub stops
sending jobs to a runner about 30 days after a newer release, so a machine left
connected for weeks keeps taking jobs.

Before it starts a job, `connect` checks the job's runner config: it must hold
only the files GitHub's do, every server in it must be GitHub's, over https, and
the runner must be named for that job. Anything else is refused and reported as
a failed job, so a gateway that was tampered with can't point the runner at a
server of its own or write files outside the runner. It can't tell a job the
gateway routed here from a runner it minted on a GitHub repo of its own, so the
terminal shows which repo each job is from.

Only one `connect` runs on a computer at a time; a second one stops and says
so. For an app that runs `connect` for you, `--events` writes one JSON event
per line to stdout and takes `pause` or `resume` on stdin (see `events.ts`).

If another `connect` signs in as this machine while it's online, this one stops
and says so. When that happens from a different network, the person who
approved the machine also gets an email, since someone else may have its token.

- `--server <url>` or `KINHIN_RELAY_URL` points it at another gateway. Changing it signs in again.
  It must be https, except for `localhost` while developing, since the token goes
  out on every connect.
- `--name <name>` changes the suggested machine name (default: the hostname if
  one is set, otherwise the Mac's Computer Name from System Settings).
- `--share only-me|anyone` sets who can run jobs on this machine without asking.
  It works on a machine that's already signed in too.
- `--concurrency <n>` sets how many jobs it runs at once. The default is 2 on a
  computer with 8 or more CPU cores, otherwise 1, and `connect` prints it. Each
  slot runs its jobs in its own copy of the runner,
  `~/.kinhin-relay/runner/<version>/slot-<n>/`, made when `connect` starts (a
  copy-on-write clone where the disk supports it). With more than one slot,
  each line of a job's output starts with its slot, such as `[slot 2]`.
- On a Mac with Apple silicon, each job runs in its own Linux VM, so a job
  can't read your files or the machine token. This needs macOS 26 and Apple's
  [container](https://github.com/apple/container/releases) tool, started with
  `container system start`. Without the tool, jobs run on the Mac itself and
  `connect` says so when it starts. Each VM starts from GitHub's runner image
  plus the everyday tools, with nothing mounted, and is deleted when the job
  ends. Jobs run on Linux arm64, and Docker works in them. `connect` builds
  the job image once per runner version.
  - Each job slot has its own network, so jobs running at the same time
    can't reach each other.
  - A firewall in the VM lets the job reach the internet but not your Mac or
    your local network. It guards against accidents: a job that sets out to
    remove it can, through Docker. `--local-network` turns the firewall off,
    for jobs that need something on your network.
  - `kinhin-relay firewall on` adds a firewall on the Mac itself, which no job
    can remove. It asks for your password and stays on after a restart.
    `kinhin-relay firewall off` removes it.
  - `--macos` also takes macOS jobs, which run on the Mac itself. Linux jobs
    still run in a VM.
  - `--cpus <n>` and `--memory <gb>` set the size of each job's VM. Without
    them each VM gets an even share of the Mac's cores and of half its memory.
    With a size and no `--concurrency`, as many jobs run at once as fit.
  - `--image <image>` starts from your own runner image, with the tools it has.
  - `--no-isolated` runs jobs on the Mac itself, where they can read your
    files. `--isolated` stops with an error when jobs can't run in VMs.
  - `connect` removes the images it downloaded or built for older runner
    versions. It never removes images you got yourself. With `--image`, the
    VMs keep your image when a newer runner comes out.
  - `~/.kinhin-relay/isolated.log` records each `container` command and its
    result, never a job's output or credentials. Send it along when you report
    a problem.
- If the machine is removed in the dashboard, `connect` deletes the saved token.
  A running `connect` exits and asks you to run it again; a new one signs in
  straight away.

A new machine runs only jobs you started (`only-me`). Right after signing in,
if any of your workspaces has other members, `connect` asks "Who can run jobs on
this machine?": Only me, or Anyone in your workspaces (teammates' and bots' jobs
too). It doesn't ask when you're alone in all of them, on later runs, or without
a terminal to answer. [`kinhin-relay share`](#kinhin-relay-share) changes it later.

When you approve the machine in the browser, you pick which of your workspaces it
runs jobs in. `connect` then prints them with `Change with: kinhin-relay workspaces`
([`kinhin-relay workspaces`](#kinhin-relay-workspaces)).

Run inside a checkout of a private repo where no job uses Kinhin Relay yet,
`connect` first asks whether to set it up (default no). Yes runs the same picker
as [`kinhin-relay init`](#kinhin-relay-init). No is remembered for that repo in
`~/.kinhin-relay/declined-repos.json`, so it doesn't ask again; `init` still
works there. It never asks outside a repo, in a public repo, in a repo that's
already set up, or without a terminal to answer.

Jobs run in `actions/runner`, GitHub's official self-hosted runner, which is downloaded into
`~/.kinhin-relay/runner/<version>` on first connect and checked against its
SHA-256. Set `KINHIN_RELAY_HOME` to keep everything somewhere else.

## `kinhin-relay login`

```sh
npx kinhin-relay login
```

Signs this machine in without putting it online: the same browser sign-in as the
first `connect`, then it saves the token and exits. It's for a coding agent
setting up Kinhin Relay (see [docs/agent-install.md](../../docs/agent-install.md)),
which can't keep `connect` running after its session ends. Run `connect`
afterwards to take jobs.

If the machine is already signed in to that gateway, it says so and exits. A
token that's no longer valid is replaced. `--server`, `--name` and `--share` work as they do
for `connect`.

## `kinhin-relay whoami`

```sh
npx kinhin-relay whoami
```

Asks the gateway who the saved machine token belongs to and prints the machine,
the workspaces it's in, who enrolled it (name and email) and whether it's online now.

- Not signed in: says so and exits 1.
- Removed (or the token is no longer valid): says so and
  exits 1. The saved token is left alone; the next `connect` replaces it.
- Gateway unreachable: prints what's saved locally, marked unverified, and exits 0.
- `--json` prints the same as JSON (never the token). `--server <url>` or
  `KINHIN_RELAY_URL` only reports a sign-in for that gateway.

## `kinhin-relay init`

```sh
npx kinhin-relay init
```

Run inside a checkout, it routes the repo's GitHub Actions jobs through
Kinhin Relay: each chosen job gets a `relay-<job>` job in front of it (the
reusable workflow in [RabinApps/kinhin-relay-actions](https://github.com/RabinApps/kinhin-relay-actions)),
and its `runs-on` becomes the relay's answer. The job's old label becomes the
fallback when no machine is free. It only edits `.github/workflows/`, keeps
comments and formatting, and never commits.

It sorts every job into one of three groups:

- **Ready**: a plain GitHub-hosted (`ubuntu-*`, `macos-*`) or Blacksmith
  (`blacksmith-*`) label. A `macos-*` job only routes to macOS machines.
  Warnings flag what to check first: Blacksmith-only actions and, on a machine
  that doesn't run jobs in a VM, services or containers (need Docker) and
  Linux package installs on a Mac.
- **Already routed**: the job runs where a relay sends it.
- **Skipped, with the reason**: a matrix, a `runs-on` expression, list or
  group, a reusable workflow, a deploy job (`environment`, `write-all`
  permissions, secrets other than `GITHUB_TOKEN`, or `id-token: write` with a
  cloud sign-in action or a publish command), Windows, or an unknown label.
  `id-token: write` on its own, such as for a remote cache, is a warning.

A public repo is refused: machines never take public repos' jobs. Visibility is
checked with an anonymous GitHub API call, so it doesn't matter which account
`gh` or git is signed in as.

- `--plan` lists the jobs and changes nothing; `--plan --json` prints them as JSON.
- `--apply <jobs>` routes jobs without prompting. Name them by id (`test`),
  `file:id` (`ci.yml:test`) when an id is in several workflows, or `all` for
  every ready job. Add `--json` for a JSON result.
- `--auto` writes `auto` instead of the label for Linux x64 jobs, so their size
  is set on the dashboard's Router page. macOS and Arm jobs keep their labels.
- `--allow-deploy <jobs>` treats those jobs as ready even though they look like
  deploy jobs, with a warning, for when you're fine giving the machine their
  secrets and cloud access. Name them in `--apply` too.

## `kinhin-relay pause` and `kinhin-relay resume`

```sh
npx kinhin-relay pause
npx kinhin-relay resume
```

Pausing stops new jobs routing to this machine while it stays connected and
enrolled. A job it's already running finishes. `resume` lets jobs route here
again. You can do the same from the machine's ⋯ menu on the
Runners page, and a running `kinhin-relay connect` prints when that happens.
In the terminal running `kinhin-relay connect`, `p` does the same.
Both exit 1 when not signed in or when the token is no longer valid.

## `kinhin-relay history`

```sh
npx kinhin-relay history              # the last 20 jobs this machine ran
npx kinhin-relay history --limit 50
npx kinhin-relay history --json
```

Lists the jobs `kinhin-relay connect` ran on this machine, newest first, with
each one's result and how long it took. They're kept in
`~/.kinhin-relay/history.jsonl`, which Kinhin Relay for Mac reads too.

## `kinhin-relay jobs`

```sh
npx kinhin-relay jobs                 # the jobs this machine ran in the last week
npx kinhin-relay jobs --before <ms>   # the page after, from the last page's hint
npx kinhin-relay jobs --result failed --repo acme/app   # only some of them
npx kinhin-relay jobs 123456789       # one job's steps and, if it failed, why
npx kinhin-relay jobs --json
```

Unlike `history`, which reads this computer's own file, `jobs` asks the
gateway, so it shows GitHub's steps for each job and, for a failed one, the
failed step, its annotations and the end of its log. Jobs running or waiting
to start on the machine come first. `--repo`, `--workflow`, `--result`
(`succeeded`, `failed` or `canceled`) and `--since <ms>` narrow the list. A
machine only sees jobs that ran on it. Kinhin Relay for Mac's Jobs window reads
the same.

## `kinhin-relay blacksmith`

```sh
npx kinhin-relay blacksmith connect
npx kinhin-relay blacksmith connect --workspace acme
```

Connects a Blacksmith organization so Settings › Providers shows its real
usage. It runs Blacksmith's own `blacksmith org-token create`, which you
approve in your browser as a Blacksmith org admin, and sends only the token it
prints (PUT /api/machines/me/providers/blacksmith/connection). It never signs
in to Blacksmith or reads Blacksmith's saved credentials. Without Blacksmith's
CLI on PATH it offers to download it into `~/.kinhin-relay/bin`, checked
against the SHA-256 Blacksmith publishes (`--yes` skips the question). The
token must be for the GitHub organization a workspace is on, and goes to that
workspace, or the one `--workspace` names, which you must own or administer.
A token for any other organization is refused. Exits 1 when not signed
in.

## `kinhin-relay share`

```sh
npx kinhin-relay share            # show the current setting
npx kinhin-relay share only-me    # run only jobs you started
npx kinhin-relay share anyone     # run any job in your workspaces
```

Who can run jobs on this machine. `only-me` takes only jobs you started on
GitHub; `anyone` takes any job in your workspaces, including teammates' and
bots'. It's one setting for all of them.
It's the same setting as the sharing icon on the machine's card on the Runners
page, and only the machine's owner can change it there. `kinhin-relay whoami`
shows it too. Exits 1 when not signed in or when the token is no longer valid.

## `kinhin-relay workspaces`

```sh
npx kinhin-relay workspaces                # list the ones it's in and the ones it isn't
npx kinhin-relay workspaces add acme       # run jobs from Acme here too
npx kinhin-relay workspaces remove acme    # stop running Acme's jobs here
```

Which of your workspaces this machine runs jobs in, the same choice as the
"Run jobs in" checkboxes when you approve it. `list` (the default) shows the
workspaces it's in, the ones it isn't, and its sharing; `--json` prints the same
as JSON. `add` and `remove` take a workspace's name or slug in any case, or its
id when two have the same name. Leave the name out in a terminal to pick from a
list.

Adding a workspace while the machine is set to `anyone` warns that anyone who can
push to that workspace's private repos can run jobs on it. Removing the last one
leaves the machine connected but taking no jobs until you add one back. Exits 1
when not signed in, when the token is no longer valid, or when no workspace has
that name.

## Building

The CLI is written in Rust. npm ships it as `kinhin-relay`, which holds only
`bin/kinhin-relay.js`, plus one `@kinhin-relay/cli-<os>-<cpu>` package per
platform with the binary (`scripts/npm-packages.mjs` makes them). The Mac app
bundles the same binary. Its version is `package.json`'s.

```sh
cargo test
cargo build --release   # target/release/kinhin-relay
cargo run -- --help     # or `pnpm kinhin-relay --help` from the repo root
```

The messages it exchanges with the gateway are checked against
`packages/machine-protocol/fixtures.json`, which the protocol package's tests
check too. `init` edits workflow files line by line rather than reprinting
them, so everything it doesn't add or change stays as written.
Releases go out through Tegami; see [.tegami/README.md](../../.tegami/README.md).
