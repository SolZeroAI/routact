// Fails when a .tegami entry names any package other than the two that are released, the CLI
// (`kinhin-relay` on npm) and the Mac app (apps/mac/scripts/release.sh), or has no heading for
// Tegami to read. Versioning a package nobody releases is a mistake, and an entry Tegami can't
// read is silently skipped, so either would surprise someone after merge. This catches it in the
// pull request instead.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const RELEASED = ["npm:kinhin-relay", "npm:@kinhin-relay/mac"];
const BUMPS = ["major", "minor", "patch"];
const dir = join(import.meta.dirname, "..", ".tegami");

const problems: string[] = [];

for (const file of readdirSync(dir)) {
  if (!file.endsWith(".md") || file.toLowerCase() === "readme.md") continue;

  const text = readFileSync(join(dir, file), "utf8");
  const [, frontmatter, body = ""] = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text) ?? [];

  if (frontmatter === undefined) {
    problems.push(`${file}: no frontmatter`);
    continue;
  }

  if (!/^#{1,6} \S/m.test(body)) problems.push(`${file}: no heading over the text`);

  const lines = frontmatter.split(/\r?\n/).filter((line) => line.trim() !== "");

  if (lines[0]?.trim() !== "packages:") problems.push(`${file}: no "packages:" map`);

  for (const line of lines.slice(1)) {
    const match = /^\s+["']?([^"']+?)["']?\s*:\s*(\w+)\s*$/.exec(line);

    if (!match) problems.push(`${file}: can't read "${line.trim()}"`);
    else if (!RELEASED.includes(match[1]!)) {
      problems.push(
        `${file}: names "${match[1]}", but only ${RELEASED.join(" and ")} are released`,
      );
    } else if (!BUMPS.includes(match[2]!)) problems.push(`${file}: "${match[2]}" isn't a bump`);
  }
}

if (problems.length > 0) {
  console.error(`tegami-lint:\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
  process.exit(1);
}
