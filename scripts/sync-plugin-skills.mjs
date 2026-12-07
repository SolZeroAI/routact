// Copies the agent skills in skills/ into the plugin, which hosts install without the rest of the
// repo. Run `pnpm plugin-skills:sync` after editing a skill; tests/plugin.test.ts fails until you do.
import { cpSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const target = new URL("../plugins/claude/kinhin-relay/skills", import.meta.url);
rmSync(target, { recursive: true, force: true });
const readme = fileURLToPath(new URL("../skills/README.md", import.meta.url));
cpSync(new URL("../skills", import.meta.url), target, {
  recursive: true,
  filter: (source) => source !== readme,
});
