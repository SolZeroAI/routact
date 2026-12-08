---
title: Jobs skip machines with full disks
date: 2026-12-03
type: Feature
description: The Router skips a self-hosted machine whose jobs keep failing in setup, such as when its disk is full, and sends jobs to the next step in your runner order.
---

- **Full disks are caught on the first job.** When a job fails because its machine ran out of disk, the Router stops sending jobs there. Other setup failures count after 3 in a row.
- **Covers runners you added from GitHub.** Kinhin Relay can't see their disks, so it reads the failed job instead.
- **You hear about it.** A skipped machine shows under Needs attention on the Runners page, and owners and admins get an email.
- **A warning before it fills.** Machines connected with the CLI or Mac app report their free disk, and the Runners page flags one with less than 5 GB left (after the next CLI release).
- **Retries leave the machine.** With automatic retries on, a job that failed on a full disk is retried on a different runner first.
- **Re-runs leave it too.** A **Re-run failed jobs** that goes straight back to a skipped runner added from GitHub picks again on another runner, with automatic retries on or off.
- **Back on its own.** One job goes back to try the machine after 10 minutes, and a job that gets past setup puts it back in use. The machine's card on the Runners page shows why it's skipped, with **Try again now** to send it the next job once it's fixed. See [When a machine keeps failing jobs in setup](/docs/concepts/routing#when-a-machine-keeps-failing-jobs-in-setup).
