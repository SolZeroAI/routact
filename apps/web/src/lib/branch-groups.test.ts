import { describe, expect, test } from "vitest";
import { groupByBranch, pinDefaultBranch } from "./branch-groups.ts";

const job = (
  id: number,
  fields: {
    branch: string | null;
    pullRequest?: number;
    title?: string;
    sha?: string;
    defaultBranch?: string;
  },
) => ({
  id,
  repositoryId: 1,
  repository: "acme/app",
  branch: fields.branch,
  pullRequest: fields.pullRequest ?? null,
  title: fields.title ?? null,
  sha: fields.sha ?? null,
  defaultBranch: fields.defaultBranch ?? "main",
});

describe("groupByBranch", () => {
  test("groups a branch's jobs, in the order of each group's newest job", () => {
    const groups = groupByBranch([
      job(1, { branch: "fix" }),
      job(2, { branch: "main" }),
      job(3, { branch: "fix", pullRequest: 7, title: "Fix the cache" }),
      job(4, { branch: null }),
      job(5, { branch: "fix" }),
    ]);

    expect(groups.map((group) => group.items.map((each) => each.id))).toEqual([
      [1, 3, 5],
      [2],
      [4],
    ]);
    // A push's run on the branch doesn't hide the pull request another run came from.
    expect(groups[0]!.pullRequest).toEqual({ number: 7, title: "Fix the cache" });
    expect(groups[1]!.pullRequest).toBeNull();
    expect(groups[2]!.branch).toBeNull();
  });

  test("keeps a commit's jobs together, newest commit first", () => {
    const groups = groupByBranch([
      job(1, { branch: "fix", sha: "b" }),
      job(2, { branch: "fix", sha: "a" }),
      job(3, { branch: "fix", sha: "b" }),
    ]);

    expect(groups[0]!.items.map((each) => each.id)).toEqual([1, 3, 2]);
  });

  test("keeps the same branch name in two repositories apart", () => {
    const other = { ...job(2, { branch: "main" }), repositoryId: 2, repository: "acme/site" };
    expect(groupByBranch([job(1, { branch: "main" }), other])).toHaveLength(2);
  });
});

describe("pinDefaultBranch", () => {
  test("puts the default branch first and keeps the rest in order", () => {
    const groups = groupByBranch([
      job(1, { branch: "fix", pullRequest: 7 }),
      job(2, { branch: "feat" }),
      job(3, { branch: "main" }),
      // A pull request from a branch named main is still a pull request.
      { ...job(4, { branch: "main", pullRequest: 9 }), repositoryId: 2 },
    ]);

    expect(pinDefaultBranch(groups).map((group) => group.items[0]!.id)).toEqual([3, 1, 2, 4]);
  });

  test("pins the branch GitHub names as default, not main or master by name", () => {
    const groups = groupByBranch([
      job(1, { branch: "main", defaultBranch: "trunk" }),
      job(2, { branch: "master", defaultBranch: "trunk" }),
      job(3, { branch: "trunk", defaultBranch: "trunk" }),
    ]);

    expect(pinDefaultBranch(groups).map((group) => group.branch)).toEqual([
      "trunk",
      "main",
      "master",
    ]);
  });

  test("pins nothing when the default branch isn't known", () => {
    const groups = groupByBranch([
      job(1, { branch: "fix" }),
      { ...job(2, { branch: "main" }), defaultBranch: null },
    ]);

    expect(pinDefaultBranch(groups).map((group) => group.branch)).toEqual(["fix", "main"]);
  });
});
