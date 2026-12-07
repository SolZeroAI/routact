import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import * as testing from "../testing.ts";
import { DAY_MS, HOUR_MS } from "../time.ts";
import { pullRequestReport } from "./pull-request-minutes.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

const INSTALLATION = 9100;
const REPO_ID = 91_000;
let ids = 900_000;

type Run = typeof schema.workflowRun.$inferInsert;

type Timing = typeof schema.jobTiming.$inferInsert;

// A finished run with one ubuntu-latest job per entry in `minutes`, `hoursAgo` hours back.
function run(
  minutes: number[],
  { hoursAgo = 1, runId, ...row }: Partial<Run> & { hoursAgo?: number; runId?: number } = {},
) {
  const id = runId ?? (ids += 1);
  const attempt = row.runAttempt ?? 1;
  const completed = Date.now() - hoursAgo * HOUR_MS;

  const workflowRun: Run = {
    id,
    runAttempt: attempt,
    installationId: INSTALLATION,
    repositoryId: REPO_ID,
    repositoryFullName: "acme/app",
    workflowName: "CI",
    defaultBranch: "main",
    displayTitle: "Commit message",
    event: "pull_request",
    headBranch: "feature",
    headSha: `sha-${id}`,
    status: "completed",
    conclusion: "success",
    githubUpdatedAt: new Date(completed),
    ...row,
  };

  const jobs: Timing[] = minutes.map((length) => ({
    id: (ids += 1),
    installationId: INSTALLATION,
    repositoryId: REPO_ID,
    repositoryFullName: "acme/app",
    runId: id,
    runAttempt: attempt,
    workflowName: "CI",
    name: "test",
    labels: ["ubuntu-latest"],
    conclusion: "success",
    runnerName: "runner",
    runnerGroupName: "GitHub Actions",
    startedAt: new Date(completed - length * 60_000),
    completedAt: new Date(completed),
  }));

  return { workflowRun, jobs };
}

describe("pull request minutes", () => {
  test("sums every push and re-run of a pull request, and matches branch pushes to it", async () => {
    const { cookie } = await testing.signIn(env);
    const { workspace } = await testing.createWorkspace(env, cookie, "PR minutes", "pr-minutes");
    const db = createDb(env.DB);
    await db.insert(schema.githubInstallation).values({
      id: INSTALLATION,
      accountId: INSTALLATION,
      accountLogin: "acme",
      accountType: "Organization",
    });
    await testing.useInstallation(env, workspace.id, INSTALLATION);

    const startedAt = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR_MS - 60_000);

    const first = run([4, 6], {
      pullRequestNumber: 12,
      displayTitle: "Add login",
      hoursAgo: 5,
      actorLogin: "ada",
      runStartedAt: startedAt(5),
      agent: "claude",
    });

    const runs = [
      first,
      // The same run tried again.
      run([3], {
        runId: first.workflowRun.id,
        runAttempt: 2,
        pullRequestNumber: 12,
        displayTitle: "Add login",
        hoursAgo: 4,
        // Someone else re-ran it later: the first person stays its author.
        actorLogin: "ada",
        startedByLogin: "grace",
        runStartedAt: startedAt(4),
      }),
      // A push before the pull request opened: no number, matched by branch. An agent's account
      // pushed it, which isn't an author.
      run([2], { event: "push", hoursAgo: 6, actorLogin: "Copilot", runStartedAt: startedAt(6) }),
      // Another pull request, on a branch whose name suggests an agent.
      run([1], { pullRequestNumber: 13, headBranch: "codex/docs", displayTitle: "Fix typo" }),
      // The default branch never counts toward a pull request.
      run([5], { event: "push", headBranch: "main" }),
      // A branch no pull request named.
      run([1.5], { event: "push", headBranch: "spike" }),
      // Before the window.
      run([9], { pullRequestNumber: 12, hoursAgo: 3 * 24 }),
    ];

    // One row a statement: D1 caps a statement's bound values.
    for (const { workflowRun, jobs } of runs) {
      await db.insert(schema.workflowRun).values(workflowRun);

      for (const job of jobs) await db.insert(schema.jobTiming).values(job);
    }

    // #12 has had a pull_request delivery; #13 hasn't.
    const opened = Date.now() - 7 * HOUR_MS;
    const merged = Date.now() - 2 * HOUR_MS;
    await db.insert(schema.pullRequest).values({
      repositoryId: REPO_ID,
      number: 12,
      installationId: INSTALLATION,
      repositoryFullName: "acme/app",
      openedAt: new Date(opened),
      mergedAt: new Date(merged),
      closedAt: new Date(merged),
      githubUpdatedAt: new Date(merged),
      // An agent's account opened it for someone: they're its author, over its runs' first person.
      authorLogin: "Copilot",
      assigneeLogin: "grace",
      // Into a branch other than the default one, which the list names.
      baseRef: "release",
      additions: 120,
      deletions: 30,
      changedFiles: 4,
    });
    // Each one's first job: #12's is the branch push before it opened.
    const firstRun = (index: number) => runs[index]!.jobs[0]!.startedAt!.getTime();

    const now = Date.now();
    const window = { from: now - DAY_MS, to: now };
    const report = await pullRequestReport(db, INSTALLATION, window, {}, now);

    expect(report).toEqual({
      summary: {
        count: 2,
        minutes: { median: 8, p90: 13.6, average: 8, total: 16 },
        cost: expect.objectContaining({ total: 0.096 }),
        prShare: 16 / 22.5,
        rerunShare: 3 / 16,
        buckets: expect.any(Array),
        agents: { with: { count: 2, median: 8 }, without: { count: 0, median: 0 } },
      },
      repositories: ["acme/app"],
      pullRequests: [
        {
          repository: "acme/app",
          number: 12,
          title: "Add login",
          minutes: 15,
          rerunMinutes: 3,
          cost: 0.09,
          commits: 2,
          openedAt: opened,
          mergedAt: merged,
          closedAt: merged,
          firstRunAt: firstRun(2),
          author: "grace",
          agent: { id: "claude", likely: false },
          size: { additions: 120, deletions: 30, files: 4 },
          base: "release",
        },
        {
          repository: "acme/app",
          number: 13,
          title: "Fix typo",
          minutes: 1,
          rerunMinutes: 0,
          cost: 0.006,
          commits: 1,
          openedAt: null,
          mergedAt: null,
          closedAt: null,
          firstRunAt: firstRun(3),
          author: null,
          agent: { id: "codex", likely: true },
          size: null,
          base: null,
        },
      ],
      outside: [{ repository: "acme/app", minutes: 6.5 }],
    });

    // In another order, a page at a time.
    const byNumber = await pullRequestReport(
      db,
      INSTALLATION,
      window,
      { sort: { id: "number", desc: false }, limit: 1 },
      now,
    );

    expect(byNumber.pullRequests.map((pr) => pr.number)).toEqual([12]);
    expect(byNumber.summary.count).toBe(2);

    const next = await pullRequestReport(
      db,
      INSTALLATION,
      window,
      { sort: { id: "number", desc: false }, offset: 1, limit: 1 },
      now,
    );

    expect(next.pullRequests.map((pr) => pr.number)).toEqual([13]);

    // Only the pull requests from one agent, against every job's minutes.
    const codex = await pullRequestReport(db, INSTALLATION, window, { agent: "codex" }, now);
    expect(codex.pullRequests.map((pr) => pr.number)).toEqual([13]);
    expect(codex.summary).toMatchObject({ count: 1, prShare: 1 / 22.5 });
    expect(codex.outside).toEqual([{ repository: "acme/app", minutes: 6.5 }]);
    const none = await pullRequestReport(db, INSTALLATION, window, { agent: "none" }, now);
    expect(none.summary.count).toBe(0);

    // Another repo has none, and still lists every repo to pick from.
    const other = await pullRequestReport(db, INSTALLATION, window, { repository: "acme/x" }, now);
    expect(other).toMatchObject({
      summary: { count: 0 },
      pullRequests: [],
      outside: [],
      repositories: ["acme/app"],
    });
  });
});
