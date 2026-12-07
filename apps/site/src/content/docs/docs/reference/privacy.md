---
title: Data and privacy
description: What Kinhin Relay sees and stores about your jobs, repos and machines.
---

Kinhin Relay needs to know about your jobs to route them, but not what's in them. Here's what it sees. The [Privacy Policy](/privacy) has the full detail.

## What we store

- **Your account**: your GitHub user id, username, name, email and avatar.
- **Workspaces**: their members and roles.
- **Repositories**: names, ids and whether each is public or private, for the GitHub accounts you connect.
- **Runs and jobs**: repo, workflow and job names, who triggered them, status, timings, and where each job was routed and why.
- **Machines**: name, OS and hardware, and when each was last online.
- **Actions usage**: minutes and amounts per repo from GitHub billing, where the App has permission.
- **Feedback and crash reports**: what you send us. After a crash, the Mac app shows you the whole report and asks before sending it. A report holds versions, the error and where in the code it happened, with no repos, paths or logs, and no name or email unless you include them.

## What it never gets

- **Your code.** The App can only read `kinhin-relay.yml`. The one exception is lint: it reads a commit with the lint job's own token, or through the separate Checks App if you install it, lints it in a sandbox with no internet access and discards it.
- **Secrets, and a copy of your logs.** Jobs on your machines use GitHub's runner, which talks to GitHub directly. When you open a failed job, the dashboard reads the end of its log from GitHub to show you, and doesn't keep it. If an owner or admin turns on [job logs or a log archive](/docs/dashboard/telemetry#job-logs), each finished job's log streams from GitHub to the endpoint or bucket they chose, with no copy kept.
- **Provider accounts.** A routed job only gets a label. The provider, such as GitHub or Depot, runs it under your agreement with them.

## AI

AI is on by default, and an owner or admin can turn it off. It reads job names and the end of failed jobs' logs to explain failures. Cloudflare runs the model, keeps nothing and trains on nothing. See [AI](/docs/dashboard/ai).

## Who sees it

Members of a workspace see its machines, runners, activity and usage. The maintainers who run the service can see accounts and workspaces when they need to, to support you or keep it running. Nothing is sold. Product analytics go to PostHog by account ID, with IDs and counts but never repo, runner or people names. Turn them off in **Settings → Profile**.

## Where it lives

The service runs on Cloudflare. Data is kept while you use the service.

## Delete your data

Delete your account from **Settings → Profile** in the dashboard. Email [privacy@relayrunner.app](mailto:privacy@relayrunner.app) to get a copy of your data or for anything else you want deleted. See [Remove Kinhin Relay](/docs/dashboard/remove) for switching off each part.
