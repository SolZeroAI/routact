import { describe, expect, test } from "vitest";
import { parseRepoConfig } from "./repo-config.ts";
import { repoChecksOf } from "./repo-checks.ts";

describe("repoChecksOf", () => {
  test("leaves out a repo with no kinhin-relay.yml", () => {
    expect(repoChecksOf("acme/app", { kind: "none" })).toBeNull();
  });

  test("lists the checks the file turns on", () => {
    const config = parseRepoConfig(
      ".github/kinhin-relay.yml",
      "checks:\n  pr-title: true\n  pr-description:\n    min-length: 50\n",
    );

    expect(repoChecksOf("acme/app", config)).toEqual({
      repository: "acme/app",
      path: ".github/kinhin-relay.yml",
      error: null,
      prTitle: { types: [] },
      prDescription: { minLength: 50 },
      lint: null,
      failingTestsComment: true,
    });
  });

  test("says when the file turns off the failing tests comment", () => {
    const config = parseRepoConfig("kinhin-relay.yml", "comments:\n  failing-tests: false\n");
    expect(repoChecksOf("acme/app", config)).toMatchObject({ failingTestsComment: false });
  });

  test("keeps an invalid file with its reason and every check off", () => {
    const config = parseRepoConfig("kinhin-relay.yml", "checks:\n  pr-titel: true\n");
    expect(repoChecksOf("acme/app", config)).toMatchObject({
      path: "kinhin-relay.yml",
      error: expect.stringContaining("pr-titel"),
      prTitle: null,
      prDescription: null,
      lint: null,
    });
  });
});
