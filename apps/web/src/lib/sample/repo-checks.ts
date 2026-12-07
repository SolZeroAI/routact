import type { RepoChecksView } from "../repo-checks.ts";

/** Example repo checks for the dev preview's Settings › GitHub page. */
export function sampleRepoChecks(): RepoChecksView {
  const none = {
    error: null,
    prTitle: null,
    prDescription: null,
    lint: null,
    failingTestsComment: true,
  };

  return {
    repositories: [
      {
        ...none,
        repository: "acme/api",
        path: ".github/kinhin-relay.yml",
        prTitle: { types: [] },
        prDescription: { minLength: 50 },
        lint: { tools: ["oxlint", "typos"], paths: [] },
      },
      {
        ...none,
        repository: "acme/docs",
        path: "kinhin-relay.yml",
        prTitle: { types: ["docs"] },
        failingTestsComment: false,
      },
      {
        ...none,
        repository: "acme/web",
        path: ".github/kinhin-relay.yml",
        error: 'checks: Unrecognized key: "pr-titel"',
      },
    ],
    checked: 12,
    total: 12,
    lintAvailable: false,
  };
}
