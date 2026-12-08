---
title: Separate networks for jobs on a Mac
date: 2026-11-29
type: Mac app
description: Kinhin Relay for Mac 0.7.1 ships CLI 0.25.0, which gives each job slot its own network so jobs running at the same time can't reach each other.
---

- **Jobs stay apart.** Each job slot on your Mac now gets its own network from Apple's container tool. Before, jobs running at the same time shared one network.
- **Turn the firewall on again.** If you use `kinhin-relay firewall on`, run it again so it covers the new networks. `connect` reminds you until you do.
- **Personal and shared runners.** The sharing setting calls a Mac that takes only your jobs a personal runner, and one shared with anyone a shared runner. Kinhin Relay for Mac 0.7.1, CLI 0.25.0.
