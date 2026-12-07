import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const root = new URL("../", import.meta.url);
const json = (path: string) => JSON.parse(readFileSync(new URL(path, root), "utf8"));

const skillFiles = (dir: string) => {
  const base = fileURLToPath(new URL(dir, root));

  return readdirSync(base, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = join(entry.parentPath, entry.name);

      return [relative(base, file), readFileSync(file, "utf8")];
    })
    .filter(([path]) => path !== "README.md")
    .sort(([a], [b]) => a.localeCompare(b));
};

// Hosts install plugins/claude/relayrunner on its own, so it carries a copy of skills/.
test("the plugin's skills match skills/ (run `pnpm plugin-skills:sync`)", () => {
  expect(skillFiles("plugins/claude/relayrunner/skills")).toEqual(skillFiles("skills"));
});

test("the Claude Code and Codex manifests name the same plugin and MCP server", () => {
  const claude = json("plugins/claude/relayrunner/.claude-plugin/plugin.json");
  const portable = json("plugins/claude/relayrunner/plugin.json");
  const mcp = json("plugins/claude/relayrunner/mcp.json");
  const claudeMcp = json("plugins/claude/relayrunner/.mcp.json");
  expect(portable.name).toBe(claude.name);
  expect(mcp.mcpServers.relayrunner.url).toBe(claudeMcp.mcpServers.relayrunner.url);

  for (const file of [".claude-plugin/marketplace.json", ".agents/plugins/marketplace.json"]) {
    const [entry] = json(file).plugins;
    expect(entry.name).toBe(claude.name);
    expect(entry.source.path ?? entry.source).toBe("./plugins/claude/relayrunner");
  }
});
