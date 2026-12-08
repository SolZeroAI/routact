// Release tooling (Tegami): changelog entries in .tegami/*.md, a version pull request, and the
// version and CHANGELOG.md of the two packages that are released, the CLI (`kinhin-relay` on npm)
// and the Mac app. See .tegami/README.md.
import { tegami } from "tegami";
import { runCli } from "tegami/cli";
import { github } from "tegami/plugins/github";

const repository = process.env.GITHUB_REPOSITORY?.trim() || "RabinApps/kinhin-relay";

const HEADINGS = { major: "Major Changes", minor: "Minor Changes", patch: "Patch Changes" };

/** Each entry's text as one list item, indented under its bullet. */
const item = (text: string) => `- ${text.trim().replaceAll("\n", "\n  ")}`;

const release = tegami({
  conventionalCommits: false,
  npm: { client: "nub", updateLockFile: true },
  // The CHANGELOG.md shape the site's changelog reads (apps/site/src/lib/changelog.ts): a
  // `## <version>` section with a `### <Major|Minor|Patch> Changes` heading and one item per entry.
  generator: {
    generate({ pkg, packageDraft }) {
      const entries = (packageDraft.changelogs ?? []).map((entry) =>
        item(entry.sections.map((section) => section.content.trim()).join("\n\n")),
      );

      return [
        `## ${pkg.version}`,
        "",
        `### ${HEADINGS[packageDraft.type ?? "patch"]}`,
        "",
        entries.join("\n"),
      ].join("\n");
    },
  },
  plugins: [
    // Opens the version pull request in CI. Publishing the CLI needs its per-platform binaries,
    // so the Release workflow builds it, publishes it and tags the release itself.
    github({
      repo: repository,
      release: false,
      versionPr: { base: "master", branch: "tegami/version-packages" },
    }),
  ],
});

await runCli(release);
