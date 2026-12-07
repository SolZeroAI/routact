---
title: AI
description: What AI does in Kinhin Relay, what it reads, and how to turn it on or off.
---

AI tells you why a job failed and what each job does. It's on for every workspace, and an owner or admin can turn it off.

## What it does

- **Failure causes**: History says why a failed job failed, such as a flaky test, a lint error or a broken runner.
- **Job types**: Performance sorts jobs by what they do (lint, tests, end-to-end tests, builds or deploys) and shows where your CI time goes in its Job types tab.
- **Smarter retries**: with [automatic retries](/docs/concepts/routing#automatic-retries) on, a job that failed on something flaky, like a timeout, gets retried too. A job that's sure to fail again isn't.

## What it reads

- Workflow, job and step names, and runner labels.
- For a failed job, the last 30 lines of its log and GitHub's error annotations. GitHub hides secrets in logs before we read them.

AI never reads your code.

## Where it goes

Cloudflare's Clef decision models answer: Clef sorts job types and the faster Clef-flash reads failures. Cloudflare hosts them on Workers AI, the same platform the rest of Kinhin Relay runs on. Your data doesn't go to any other AI company.

- **Nothing is kept.** Cloudflare doesn't keep what we send once it answers, and we don't keep it either. We only save the answer, such as "flaky test".
- **Nothing trains models.** Cloudflare doesn't train on it, and neither do we.

## Turn it on or off

1. Open **Settings → General**. Owners and admins can change it.
2. Check or clear **Label jobs and failures with AI**.

Turning it off stops AI right away and hides its labels, so History and Performance look as they would without it. The labels stay saved and come back if you turn AI on again.

## Delete saved labels

In **Settings → General**, **Delete saved labels** deletes every job type and failure cause AI saved, after you confirm. You can't undo it. If AI is still on, it labels jobs again as they run.
