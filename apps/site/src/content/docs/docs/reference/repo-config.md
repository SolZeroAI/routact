---
title: Repo config
description: The kinhin-relay.yml file, which sets a repo's checks, retries and pull request comments.
---

`kinhin-relay.yml` turns on [optimized checks](/docs/concepts/optimized-checks) for every pull request in a repo, with no workflow. Put it at `.github/kinhin-relay.yml` or the repo root.

Checks read it from the default branch, so a pull request can't change the checks it gets.

```yaml
checks:
  pr-title: true
  pr-description: true
  lint: [oxlint, typos]
```

## `checks.pr-title`

`true` posts a **PR title** check on each pull request that passes when the title is a Conventional Commit. To narrow the allowed types:

```yaml
checks:
  pr-title:
    types: [feat, fix, docs, chore]
```

By default, all the usual Conventional Commit types are allowed.

## `checks.pr-description`

`true` posts a **PR description** check on each pull request that fails when the description is empty. HTML comments don't count, so a PR template left as is still fails. To ask for more than a line:

```yaml
checks:
  pr-description:
    min-length: 50 # characters
```

The PR title and description checks are open to every repo, public ones included. They run from the pull request alone and never read your code.

## `checks.lint`

A list of linters to run on each pull request: any of `oxlint`, `oxfmt`, `ruff`, `actionlint`, `zizmor`, `shellcheck` and `typos`. To count only some files:

```yaml
checks:
  lint:
    tools: [oxlint]
    paths: ["apps/**"]
```

Each tool gets a `Lint / <tool>` check run. Lint needs the Kinhin Relay Checks GitHub App and is in preview.

## `retry`

Turns [automatic retries](/docs/concepts/routing#automatic-retries) on or off for the repo, whatever the workspace sets. `true` uses the workspace's choices, `false` turns retries off here, and you can set either choice:

```yaml
retry:
  runner: other # any, same or other
  max: 2 # retries per run, 1 or 2
```

## `comments.failing-tests`

When a run on a pull request (including one from a fork) fails a test, the Kinhin Relay GitHub App posts one comment that lists each failing test with a link to its job's log. Later runs edit the same comment: new failures are added, fixed tests are struck through, and it says when every test passes. Pull requests whose tests pass never get one, and if you delete the comment, it isn't posted again on that pull request.

Test names come from your test reporter's annotations, or from the log for Vitest, Jest, pytest, Go, Cargo and RSpec. The comment is on by default. To turn it off:

```yaml
comments:
  failing-tests: false
```

## Mistakes

The file is checked strictly. An unknown key or a bad value fails the check with the reason, instead of being ignored.
