# Claude Code and Codex plugin

The plugin in [`plugins/claude/kinhin-relay`](../plugins/claude/kinhin-relay) bundles the hosted MCP server (`https://agents.relayrunner.app/mcp`) and the three skills in [`skills/`](../skills). This repo is also the marketplace that people install it from, in both Claude Code and Codex. The plugin's [README](../plugins/claude/kinhin-relay/README.md) covers installing and using it. This page covers maintaining it.

The layout matches buildinternet/uploads and buildinternet/releases.

## Files

| File                                                     | Read by     | What it holds                                                                       |
| -------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------- |
| `.claude-plugin/marketplace.json`                        | Claude Code | The marketplace, with one entry pointing at the plugin folder                       |
| `.agents/plugins/marketplace.json`                       | Codex       | The same marketplace in Codex's format                                              |
| `plugins/claude/kinhin-relay/.claude-plugin/plugin.json` | Claude Code | The plugin manifest and listing fields                                              |
| `plugins/claude/kinhin-relay/.mcp.json`                  | Claude Code | The MCP server                                                                      |
| `plugins/claude/kinhin-relay/plugin.json`                | Codex       | The Agent Plugins manifest, with Codex's listing copy under `extensions.com.openai` |
| `plugins/claude/kinhin-relay/mcp.json`                   | Codex       | The MCP server in the Agent Plugins format                                          |
| `plugins/claude/kinhin-relay/skills/`                    | Both        | A generated copy of `skills/`                                                       |
| `plugins/claude/kinhin-relay/assets/icon.png`            | Both        | The listing icon                                                                    |

Hosts install the plugin folder on its own, so everything the plugin uses has to live inside it. That's why the folder holds its own icon and a copy of the skills.

## Change a skill

Edit the skill in `skills/`, never the copy in the plugin, then run:

```sh
pnpm plugin-skills:sync
```

`tests/plugin.test.ts` fails until the copy matches. `skills/` stays the source of truth because `npx skills add`, the MCP server (`apps/agents/src/skills.ts`) and the raw GitHub links in the docs and dashboard all read it there.

The copy can't be a symlink: Codex drops symlinks when it installs a plugin, which leaves the plugin with no skills.

## Change the MCP server URL or the plugin name

Change it in both manifests and both MCP files. `tests/plugin.test.ts` checks that the Claude Code and Codex files name the same plugin and server URL, and that both marketplaces point at the plugin folder.

## Releases

Neither manifest sets a `version`, so there's nothing to bump. Claude Code versions the plugin by commit, and Codex reinstalls it when the marketplace has new commits. A change reaches people once it merges to `main` and they update the plugin.

## Check it locally

```sh
claude plugin validate .
claude plugin validate ./plugins/claude/kinhin-relay
```

The only expected warning is the missing `version`. To try an install from your checkout, run `claude plugin marketplace add .` and `claude plugin install kinhin-relay@kinhin-relay`, or `codex plugin marketplace add .` and `codex plugin add kinhin-relay@kinhin-relay`.
