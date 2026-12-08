# Kinhin Relay plugin

Route your GitHub Actions jobs across your own machines and other runner providers, and ask your agent about your CI. The plugin bundles Kinhin Relay's skills and its hosted MCP server.

The plugin is this one folder. `.claude-plugin/plugin.json` is the Claude Code manifest and `.mcp.json` declares the MCP server for it. `plugin.json` and `mcp.json` are the same plugin in the Agent Plugins format that Codex reads. `skills/` is a copy of the repo's [`skills/`](../../../skills): edit those, then run `pnpm plugin-skills:sync`. See [docs/agent-plugin.md](../../../docs/agent-plugin.md) for maintaining the plugin.

## What it bundles

| Component                  | Claude Code invocation                   | Purpose                                                        |
| -------------------------- | ---------------------------------------- | -------------------------------------------------------------- |
| `kinhin-relay` skill       | `/kinhin-relay:kinhin-relay`             | Set up machines with the CLI and run them day to day           |
| `kinhin-relay-route-jobs`  | `/kinhin-relay:kinhin-relay-route-jobs`  | Route a repo's jobs, and explain the jobs it skips             |
| `kinhin-relay-ci-insights` | `/kinhin-relay:kinhin-relay-ci-insights` | Answer questions about runners, runs and usage through the MCP |
| Kinhin Relay MCP server    | (tools)                                  | Hosted server at `https://relay.kinhin.dev/mcp`                |

## Install

### Claude Code

```
/plugin marketplace add RabinApps/kinhin-relay
/plugin install kinhin-relay@kinhin-relay
```

Then run `/mcp` to sign in.

### Codex

```sh
codex plugin marketplace add RabinApps/kinhin-relay
codex plugin add kinhin-relay@kinhin-relay
codex mcp login kinhin-relay
```

## Sign in

The MCP server opens Kinhin Relay's sign-in in your browser. Sign in with GitHub and pick the workspaces the agent may read. It can only change settings after you turn on **Allow changes** for it under **Settings → Agents**. See [MCP server](https://relay.kinhin.dev/docs/reference/mcp).

## Data and network access

The plugin reaches `relay.kinhin.dev/mcp`, the hosted MCP server. It reads your workspace's runners, runs, routing and usage, and changes routing settings only where you allow it. The skills also tell your agent how to use the `kinhin-relay` CLI, which talks to `relay.kinhin.dev` when you run it. See the [privacy policy](https://relay.kinhin.dev/privacy) and [terms](https://relay.kinhin.dev/terms).

## Updating

In Claude Code:

```
/plugin marketplace update kinhin-relay
/plugin update kinhin-relay@kinhin-relay
```

Codex picks up new commits when it refreshes the marketplace.

## License

Apache-2.0, the same as this repository.
