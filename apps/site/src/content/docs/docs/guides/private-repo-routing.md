---
title: Route jobs in private repositories safely
description: Choose which providers can take jobs that use secrets, and keep a required check from passing when its relay fails.
sidebar:
  label: Private repositories
---

Jobs in private repositories often use secrets or the repository token. This guide limits which providers can take those jobs and keeps a required check from passing when its relay fails.

## 1. Name the providers you trust

Give the relay an exact label for each provider the job may use, and leave out `os`, `arch` and `cpus`. Then only the providers you name can take the job, even if others are in your runner order. See [Exact labels](/docs/reference/relay-inputs#exact-labels).

```yaml
jobs:
  relay-test:
    uses: RabinApps/kinhin-relay-actions/.github/workflows/relay.yml@v1
    with:
      blacksmith: blacksmith-2vcpu-ubuntu-2404
      github: ubuntu-latest
```

Name only providers you trust with the job's code and secrets, and install each one's GitHub App on the repo.

## 2. Run the required check when the relay fails

```yaml
test:
  needs: relay-test
  if: ${{ !cancelled() }}
  runs-on: ${{ needs.relay-test.outputs.runner || 'ubuntu-latest' }}
  steps: ...
```

If the relay fails, `test` still runs, on `ubuntu-latest`. Without `!cancelled()`, a failed relay skips `test`, and GitHub [reports a skipped job as successful](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-jobs-with-conditions), so a required check could pass without running.

Make `test` the required check, not the relay.

The fallback only helps once the relay has ended. If the Router can't answer at all, the relay stays queued. See [When Kinhin Relay can't answer](/docs/concepts/routing#when-kinhin-relay-cant-answer).

## What the Router receives

The relay job asks for no permissions and no cache access. When a provider never picks up a job, the Router claims that job to end it, and so receives its secrets and token. See [Relay jobs](/docs/reference/security#relay-jobs).
