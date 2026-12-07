---
title: Remove Kinhin Relay
description: Switching jobs back, disconnecting machines and uninstalling the GitHub App.
sidebar:
  label: Remove
---

You can stop using Kinhin Relay at any time. Here's how to undo each part.

## 1. Switch your jobs back

For each routed job, delete its `relay-<job>` job and put a label back in `runs-on`:

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps: ...
```

Do this before uninstalling the App. A relay job with nobody to answer it stays queued until GitHub cancels it after 24 hours.

To pause routing without editing workflows, stop every machine and keep GitHub-hosted in the runner order. Jobs then run on GitHub.

## 2. Disconnect your machines

Stop `kinhin-relay connect` on each machine and remove it from the **Runners** page. To delete the CLI's files, remove `~/.kinhin-relay`.

## 3. Remove added runners

Remove any [existing runners](/docs/runners/self-hosted#runners-your-org-already-has) you added. This takes the Kinhin Relay label off them. The runners stay registered in your org.

## 4. Uninstall the GitHub Apps

On GitHub, go to your organization's or account's **Settings → GitHub Apps** and uninstall **Kinhin Relay**, and **Kinhin Relay Checks** if you installed it.

## 5. Delete your account

In the dashboard, go to **Settings → Profile** and choose **Delete account**. The dialog lists what goes before you confirm:

- Your profile, GitHub sign-in, agent access and email settings.
- Your personal runners. They stop taking jobs right away.
- The workspace for your own GitHub account, with its data. The GitHub App is uninstalled from your account too.

Workspaces for GitHub organizations stay for their other members, and Activity there keeps what happened without your name. If nobody else has signed in to an organization's workspace, you choose:

- If you're an owner or admin there, tick it to delete it too. This uninstalls the GitHub App from the organization. Leave it unticked to keep it for the organization.
- Otherwise, ask an organization owner to uninstall the App (step 4), or have someone else from the organization sign in first. Until then you can't delete your account.

To get a copy of your data, email [privacy@relayrunner.app](mailto:privacy@relayrunner.app). See [Data and privacy](/docs/reference/privacy).
