# Agent skills

Skills that teach coding agents to use Kinhin Relay: `kinhin-relay` for the CLI, `kinhin-relay-route-jobs` for routing a repo's jobs, and `kinhin-relay-ci-insights` for reading your CI through the MCP server. Install them with the [skills CLI](https://skills.sh):

```sh
npx skills add RabinApps/kinhin-relay
```

See [Set up with an agent](https://relay.kinhin.dev/docs/get-started/agents#install-the-skills) for what each one does. The [MCP server](https://relay.kinhin.dev/docs/reference/mcp#skills) serves the same files at `skill://<name>/SKILL.md`, so a new file here also needs a line in `apps/agents/src/skills.ts`. The Claude Code and Codex plugin in [`plugins/claude/kinhin-relay`](../plugins/claude/kinhin-relay) carries a copy: run `pnpm plugin-skills:sync` after you change a skill. See [docs/agent-plugin.md](../docs/agent-plugin.md).

These are for people who use Kinhin Relay; skills for working on this repo live in `.agents/skills`.
