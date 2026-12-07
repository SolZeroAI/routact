import { beforeAll, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import type { InstallationTask } from "../github/installation-queue.ts";
import {
  enqueueSignalRollups,
  lastUtcDays,
  rollUpSignals,
  type SignalRunsReport,
  type SignalsReport,
  utcDaysOf,
} from "./signals.ts";
import { withPrior } from "./report-window.ts";
import * as testing from "../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

const MINUTE = 60_000;

// One moment for every helper, so runs line up to the millisecond.
const NOW = Date.now();
let workspaces = 0;
let ids = 900_000;

async function connectedWorkspace({ isPrivate = true } = {}) {
  workspaces += 1;
  const { cookie: signedIn } = await testing.signIn(env);

  const { workspace, cookie } = await testing.createWorkspace(
    env,
    signedIn,
    `Signals ${workspaces}`,
    `signals-${workspaces}`,
  );

  const installationId = 9100 + workspaces;
  const repositoryId = installationId * 10;
  const db = createDb(env.DB);
  await db.insert(schema.githubInstallation).values({
    id: installationId,
    accountId: installationId,
    accountLogin: `signals-org-${workspaces}`,
    accountType: "Organization",
  });
  await db.insert(schema.githubRepository).values({
    id: repositoryId,
    installationId,
    fullName: "acme/app",
    private: isPrivate,
    githubStateAt: new Date(),
  });
  await testing.useInstallation(env, workspace.id, installationId);

  return { cookie, installationId, repositoryId, workspaceId: workspace.id };
}

type Ctx = Awaited<ReturnType<typeof connectedWorkspace>>;

// A finished run attempt and its one job, which ran from `start` for `minutes` (both minutes ago).
async function runWithJob(
  { installationId, repositoryId }: Ctx,
  {
    start,
    minutes,
    ...run
  }: { start: number; minutes: number } & Partial<typeof schema.workflowRun.$inferInsert>,
) {
  ids += 1;
  const startedAt = NOW - start * MINUTE;
  const completedAt = startedAt + minutes * MINUTE;
  const db = createDb(env.DB);
  await db.insert(schema.workflowRun).values({
    id: ids,
    runAttempt: 1,
    installationId,
    repositoryId,
    repositoryFullName: "acme/app",
    workflowName: "CI",
    workflowId: 7,
    workflowPath: ".github/workflows/ci.yml",
    defaultBranch: "main",
    event: "pull_request",
    headBranch: "feature",
    headSha: `sha-${ids}`,
    status: "completed",
    conclusion: "success",
    runStartedAt: new Date(startedAt),
    githubUpdatedAt: new Date(completedAt),
    ...run,
  });
  await db.insert(schema.jobTiming).values({
    id: ids,
    installationId,
    repositoryId,
    repositoryFullName: "acme/app",
    runId: ids,
    runAttempt: 1,
    workflowName: run.workflowName ?? "CI",
    name: "test",
    labels: ["ubuntu-latest"],
    conclusion: run.conclusion === "cancelled" ? "cancelled" : "success",
    runnerName: "runner",
    runnerGroupName: "GitHub Actions",
    queuedAt: new Date(startedAt),
    startedAt: new Date(startedAt),
    completedAt: new Date(completedAt),
  });

  return ids;
}

async function shortJobs(
  { installationId, repositoryId }: Ctx,
  count: number,
  { seconds = 15, name = "lint" } = {},
) {
  const db = createDb(env.DB);

  for (let i = 0; i < count; i += 1) {
    ids += 1;
    const completedAt = NOW - (i + 1) * MINUTE;
    await db.insert(schema.jobTiming).values({
      id: ids,
      installationId,
      repositoryId,
      repositoryFullName: "acme/app",
      runId: ids,
      runAttempt: 1,
      workflowName: "Lint",
      name,
      labels: ["ubuntu-latest"],
      conclusion: "success",
      runnerName: "runner",
      runnerGroupName: "GitHub Actions",
      queuedAt: new Date(completedAt - seconds * 1000),
      startedAt: new Date(completedAt - seconds * 1000),
      completedAt: new Date(completedAt),
    });
  }
}

// One finished job, `start` minutes ago for `minutes`, queued `waited` minutes before it started.
async function job(
  { installationId, repositoryId }: Ctx,
  {
    start,
    minutes,
    waited = 0,
    ...rest
  }: { start: number; minutes: number; waited?: number } & Partial<
    typeof schema.jobTiming.$inferInsert
  >,
) {
  ids += 1;
  const startedAt = NOW - start * MINUTE;
  await createDb(env.DB)
    .insert(schema.jobTiming)
    .values({
      id: ids,
      installationId,
      repositoryId,
      repositoryFullName: "acme/app",
      runId: ids,
      runAttempt: 1,
      workflowName: "CI",
      name: "test",
      labels: ["ubuntu-latest"],
      conclusion: "success",
      runnerName: "runner",
      runnerGroupName: "GitHub Actions",
      queuedAt: new Date(startedAt - waited * MINUTE),
      startedAt: new Date(startedAt),
      completedAt: new Date(startedAt + minutes * MINUTE),
      ...rest,
    });
}

// The workflow_run row for a run's re-run `attempt`, started `start` minutes ago.
async function rerun(
  { installationId, repositoryId }: Ctx,
  id: number,
  attempt: number,
  start: number,
) {
  await createDb(env.DB)
    .insert(schema.workflowRun)
    .values({
      id,
      runAttempt: attempt,
      installationId,
      repositoryId,
      repositoryFullName: "acme/app",
      workflowName: "CI",
      workflowPath: ".github/workflows/ci.yml",
      event: "pull_request",
      headSha: `sha-${id}`,
      status: "completed",
      conclusion: "success",
      runStartedAt: new Date(NOW - start * MINUTE),
      githubUpdatedAt: new Date(NOW - start * MINUTE + 5 * MINUTE),
    });
}

// The files read for a pull request, as src/checks/pull-request-paths.ts stores them.
async function prFiles(
  { installationId, repositoryId }: Ctx,
  pullRequestNumber: number,
  areas: string[],
  docsOnly = false,
) {
  await createDb(env.DB)
    .insert(schema.pullRequestPaths)
    .values({
      installationId,
      repositoryId,
      pullRequestNumber,
      headSha: "sha",
      areas,
      docsOnly,
      readAt: new Date(NOW),
    });
}

async function dayRows(installationId: number, signal: string) {
  return createDb(env.DB)
    .select()
    .from(schema.signalDay)
    .where(eq(schema.signalDay.installationId, installationId))
    .then((rows) => rows.filter((row) => row.signal === signal));
}

function sum(rows: { count: number; runMs: number }[]) {
  return {
    count: rows.reduce((total, row) => total + row.count, 0),
    minutes: rows.reduce((total, row) => total + row.runMs, 0) / MINUTE,
  };
}

async function report(cookie: string, query = "") {
  const res = await testing.call(env, `/signals?days=7${query}`, cookie);
  expect(res.status).toBe(200);

  return (await res.json()) as SignalsReport;
}

describe("day ranges", () => {
  const now = Date.parse("2026-11-20T15:00:00Z");
  const DAY = 86_400_000;

  test("the last N days include today", () => {
    expect(lastUtcDays(7, now)).toEqual({
      start: Date.parse("2026-11-14"),
      end: Date.parse("2026-11-21"),
      priorStart: Date.parse("2026-11-07"),
    });
  });

  test("a calendar range takes the UTC days nearest its local midnights", () => {
    // This month in UTC-8: Nov 1 08:00 UTC to now, against Oct 1 07:00 UTC (daylight time).
    const month = withPrior(
      { from: Date.parse("2026-11-01T08:00:00Z"), to: now },
      Date.parse("2026-10-01T07:00:00Z"),
    );

    expect(utcDaysOf(month, now)).toEqual({
      start: Date.parse("2026-11-01"),
      end: Date.parse("2026-11-21"),
      priorStart: Date.parse("2026-10-01"),
    });

    // Last week in UTC+9 ends on Monday 00:00 local, Sunday 15:00 UTC.
    const lastWeek = withPrior({
      from: Date.parse("2026-11-08T15:00:00Z"),
      to: Date.parse("2026-11-15T15:00:00Z"),
    });

    expect(utcDaysOf(lastWeek, now)).toEqual({
      start: Date.parse("2026-11-09"),
      end: Date.parse("2026-11-16"),
      priorStart: Date.parse("2026-11-09") - 7 * DAY,
    });
  });
});

describe("rollUpSignals", () => {
  test("counts the part of a run that kept going after a newer push to its branch", async () => {
    const ctx = await connectedWorkspace();
    // 60 minutes long; the next push started 20 minutes in, so 40 minutes were superseded.
    await runWithJob(ctx, { start: 120, minutes: 60 });
    await runWithJob(ctx, { start: 100, minutes: 30 });
    // Cancelled when the newer run started: concurrency is on, nothing to count.
    await runWithJob(ctx, {
      start: 300,
      minutes: 30,
      headBranch: "other",
      conclusion: "cancelled",
    });
    await runWithJob(ctx, { start: 290, minutes: 30, headBranch: "other" });
    // The default branch keeps every run, so it's left out.
    await runWithJob(ctx, { start: 500, minutes: 30, headBranch: "main", event: "push" });
    await runWithJob(ctx, { start: 490, minutes: 30, headBranch: "main", event: "push" });

    await rollUpSignals(createDb(env.DB), ctx.installationId);
    const rows = await dayRows(ctx.installationId, "no-concurrency");
    expect(sum(rows)).toEqual({ count: 1, minutes: 40 });
    expect(rows[0]).toMatchObject({
      subject: "CI",
      workflowPath: ".github/workflows/ci.yml",
      repositoryFullName: "acme/app",
    });
    // 40 ubuntu-latest minutes in a private repo.
    expect(rows.reduce((total, row) => total + row.cost, 0)).toBeCloseTo(0.24);
  });

  test("counts the push run of a commit that also ran from a pull request", async () => {
    const ctx = await connectedWorkspace();
    await runWithJob(ctx, {
      start: 60,
      minutes: 10,
      event: "push",
      headSha: "same",
      headBranch: "a",
    });
    await runWithJob(ctx, { start: 58, minutes: 12, headSha: "same", headBranch: "a" });
    // Another workflow on the same commit isn't a repeat.
    await runWithJob(ctx, {
      start: 600,
      minutes: 10,
      event: "push",
      headSha: "solo",
      headBranch: "b",
      workflowName: "Deploy",
      workflowId: 8,
    });
    await runWithJob(ctx, { start: 590, minutes: 10, headSha: "solo", headBranch: "b" });

    await rollUpSignals(createDb(env.DB), ctx.installationId);
    expect(sum(await dayRows(ctx.installationId, "same-commit"))).toEqual({
      count: 1,
      minutes: 10,
    });
  });

  test("counts the unused part of short jobs on billed runners, and not in public repos", async () => {
    const paid = await connectedWorkspace();
    await shortJobs(paid, 4);
    await rollUpSignals(createDb(env.DB), paid.installationId);
    const rows = await dayRows(paid.installationId, "short-jobs");
    // Four 15-second jobs each pay for 45 seconds they didn't use.
    expect(sum(rows)).toEqual({ count: 4, minutes: 3 });
    expect(rows[0]?.subject).toBe("Lint › lint");

    const free = await connectedWorkspace({ isPrivate: false });
    await shortJobs(free, 4);
    await rollUpSignals(createDb(env.DB), free.installationId);
    expect(await dayRows(free.installationId, "short-jobs")).toEqual([]);
    expect(sum(await dayRows(free.installationId, "total")).count).toBe(4);
  });

  test("counts jobs that waited over a minute for a runner, picks left out", async () => {
    const ctx = await connectedWorkspace();
    await job(ctx, { start: 30, minutes: 2, waited: 5 });
    await job(ctx, { start: 20, minutes: 2, waited: 0.5 });
    await job(ctx, { start: 10, minutes: 1, waited: 8, labels: ["kinhin-relay"] });
    await rollUpSignals(createDb(env.DB), ctx.installationId);
    const rows = await dayRows(ctx.installationId, "queue-waits");
    expect(sum(rows)).toEqual({ count: 1, minutes: 5 });
    expect(rows[0]).toMatchObject({ subject: "ubuntu-latest", cost: 0 });
    expect(rows[0]!.runnerKey).toMatch(/^github:/);
    // Summed per whole UTC day.
    expect(rows[0]!.day.getTime() % (24 * 60 * MINUTE)).toBe(0);
  });

  test("names the machine waited-for jobs ran on, or their labels when they ran on several", async () => {
    const labels = ["self-hosted", "mac"];
    const group = { labels, runnerGroupName: "Default", waited: 5 };
    const one = await connectedWorkspace();
    await job(one, { start: 30, minutes: 2, machineId: "m1", ...group });
    await job(one, { start: 30, minutes: 2, machineId: "m1", name: "lint", ...group });
    await rollUpSignals(createDb(env.DB), one.installationId);
    expect((await dayRows(one.installationId, "queue-waits"))[0]?.runnerKey).toBe("machine:m1");

    const two = await connectedWorkspace();
    await job(two, { start: 30, minutes: 2, machineId: "m1", ...group });
    await job(two, { start: 30, minutes: 2, machineId: "m2", name: "lint", ...group });
    await rollUpSignals(createDb(env.DB), two.installationId);
    expect((await dayRows(two.installationId, "queue-waits"))[0]?.runnerKey).toBe(
      "self-hosted:default",
    );
  });

  test("names the added runner that routed jobs waited for, not Kinhin Relay's label on it", async () => {
    const ctx = await connectedWorkspace();
    await createDb(env.DB).insert(schema.machine).values({
      id: "added-runner",
      workspaceId: ctx.workspaceId,
      name: "studio-mini",
      source: "github",
      routingLabel: "rr-runner-8a163c63",
    });
    // Past the 30-minute floor, so the signal is listed.
    await job(ctx, { start: 90, minutes: 2, waited: 20, labels: ["rr-runner-8a163c63"] });
    await job(ctx, { start: 60, minutes: 2, waited: 20 });
    await rollUpSignals(createDb(env.DB), ctx.installationId);
    const rows = (await report(ctx.cookie)).signals.find((s) => s.id === "queue-waits")!.rows;
    expect(rows.find((row) => row.subject === "rr-runner-8a163c63")).toMatchObject({
      runnerName: "studio-mini",
      labels: null,
    });
    expect(rows.find((row) => row.subject === "ubuntu-latest")).toMatchObject({
      runnerName: null,
      labels: ["ubuntu-latest"],
    });
  });

  test("counts the time a run kept going on one job after the jobs beside it finished", async () => {
    const ctx = await connectedWorkspace();
    // Side by side: e2e runs 6 minutes past lint.
    await job(ctx, { start: 60, minutes: 10, runId: 1, name: "e2e" });
    await job(ctx, { start: 60, minutes: 4, runId: 1, name: "lint" });
    // Deploy needs build, so it starts after build finished: not counted.
    await job(ctx, { start: 120, minutes: 3, runId: 2, name: "build" });
    await job(ctx, { start: 117, minutes: 5, runId: 2, name: "deploy" });
    await rollUpSignals(createDb(env.DB), ctx.installationId);
    const rows = await dayRows(ctx.installationId, "slowest-job");
    expect(sum(rows)).toEqual({ count: 1, minutes: 6 });
    expect(rows[0]?.subject).toBe("CI › e2e");
  });

  test("counts failed jobs that passed on the next attempt, with the failed attempt's time", async () => {
    const ctx = await connectedWorkspace();
    await job(ctx, { start: 60, minutes: 5, runId: 3, conclusion: "failure" });
    await rerun(ctx, 3, 2, 50);
    await job(ctx, { start: 50, minutes: 5, runId: 3, runAttempt: 2 });
    // Failed on the re-run too: not flaky.
    await job(ctx, { start: 40, minutes: 5, runId: 4, conclusion: "failure" });
    await rerun(ctx, 4, 2, 30);
    await job(ctx, { start: 30, minutes: 5, runId: 4, runAttempt: 2, conclusion: "failure" });
    await rollUpSignals(createDb(env.DB), ctx.installationId);
    const rows = await dayRows(ctx.installationId, "flaky-jobs");
    expect(sum(rows)).toEqual({ count: 1, minutes: 5 });
    // 5 ubuntu-latest minutes in a private repo.
    expect(rows[0]?.cost).toBeCloseTo(0.03);
    expect(rows[0]?.workflowPath).toBe(".github/workflows/ci.yml");
  });

  test("counts a flaky job on the day its re-run passed, so a later rollup keeps to its days", async () => {
    const ctx = await connectedWorkspace();
    // Minutes since today's UTC midnight: a start past it ran yesterday.
    const today = Math.floor(NOW / (1440 * MINUTE)) * 1440 * MINUTE;
    const sinceMidnight = (NOW - today) / MINUTE;
    // Failed and passed yesterday.
    await job(ctx, { start: sinceMidnight + 120, minutes: 5, runId: 9105, conclusion: "failure" });
    await rerun(ctx, 9105, 2, sinceMidnight + 110);
    await job(ctx, { start: sinceMidnight + 110, minutes: 5, runId: 9105, runAttempt: 2 });
    // Failed yesterday; its re-run passed after midnight.
    await job(ctx, { start: sinceMidnight + 60, minutes: 5, runId: 9106, conclusion: "failure" });
    await rollUpSignals(createDb(env.DB), ctx.installationId, today - 30 * MINUTE);
    await rerun(ctx, 9106, 2, sinceMidnight - 30);
    await job(ctx, { start: sinceMidnight - 30, minutes: 5, runId: 9106, runAttempt: 2 });
    // Four hours in, the rollup replaces only today.
    await rollUpSignals(createDb(env.DB), ctx.installationId, today + 240 * MINUTE);
    const rows = await dayRows(ctx.installationId, "flaky-jobs");
    expect(rows.map((row) => [row.day.getTime(), row.count])).toEqual(
      expect.arrayContaining([
        [today - 1440 * MINUTE, 1],
        [today, 1],
      ]),
    );
  });

  test("counts jobs their runner failed before any step as runner failures, not flaky", async () => {
    const ctx = await connectedWorkspace();
    await job(ctx, { start: 60, minutes: 1, runId: 5, conclusion: "failure", ranSteps: false });
    await rerun(ctx, 5, 2, 50);
    await job(ctx, { start: 50, minutes: 5, runId: 5, runAttempt: 2 });
    // Failed in a step: neither a runner failure nor (without a passing re-run) flaky.
    await job(ctx, { start: 40, minutes: 3, conclusion: "failure", ranSteps: true });
    await rollUpSignals(createDb(env.DB), ctx.installationId);
    expect(await dayRows(ctx.installationId, "flaky-jobs")).toEqual([]);
    const rows = await dayRows(ctx.installationId, "runner-failures");
    expect(sum(rows)).toEqual({ count: 1, minutes: 1 });
    expect(rows[0]?.subject).toBe("ubuntu-latest");
  });

  test("counts runs for docs-titled changes, except docs workflows", async () => {
    const ctx = await connectedWorkspace();
    await runWithJob(ctx, { start: 60, minutes: 8, displayTitle: "docs: fix a typo" });
    await runWithJob(ctx, {
      start: 50,
      minutes: 3,
      displayTitle: "docs(site): fix a typo",
      workflowName: "Docs",
    });
    await runWithJob(ctx, { start: 40, minutes: 6, displayTitle: "feat: add a page" });
    await rollUpSignals(createDb(env.DB), ctx.installationId);
    const rows = await dayRows(ctx.installationId, "docs-changes");
    expect(sum(rows)).toEqual({ count: 1, minutes: 8 });
    expect(rows[0]?.subject).toBe("CI");
  });

  test("counts branch runs that start ten or more jobs", async () => {
    const ctx = await connectedWorkspace();
    const wide = await runWithJob(ctx, { start: 60, minutes: 2 });

    for (let i = 1; i < 10; i += 1) {
      await job(ctx, { start: 60, minutes: 2, runId: wide, name: `test (${i})` });
    }

    // Nine jobs on a branch, and ten on the default branch: neither counts.
    const narrow = await runWithJob(ctx, { start: 40, minutes: 2 });

    for (let i = 1; i < 9; i += 1) {
      await job(ctx, { start: 40, minutes: 2, runId: narrow, name: `test (${i})` });
    }

    const main = await runWithJob(ctx, {
      start: 20,
      minutes: 2,
      headBranch: "main",
      event: "push",
    });

    for (let i = 1; i < 10; i += 1) {
      await job(ctx, { start: 20, minutes: 2, runId: main, name: `test (${i})` });
    }

    await rollUpSignals(createDb(env.DB), ctx.installationId);
    expect(sum(await dayRows(ctx.installationId, "wide-fanout"))).toEqual({
      count: 1,
      minutes: 20,
    });
  });

  test("splits every job by who started its run, workflow, branch and trigger", async () => {
    const ctx = await connectedWorkspace();

    const first = await runWithJob(ctx, {
      start: 60,
      minutes: 4,
      startedByLogin: "ana",
      event: "push",
    });

    await job(ctx, { start: 60, minutes: 6, runId: first, name: "build" });
    await runWithJob(ctx, { start: 40, minutes: 3, actorLogin: "sam", headBranch: "main" });
    // Jobs whose run we never saw share the empty subject.
    await shortJobs(ctx, 2);
    await rollUpSignals(createDb(env.DB), ctx.installationId);

    // Summed per subject, since jobs from an hour ago fall on yesterday just after UTC midnight.
    const by = async (view: string) => {
      const totals: Record<string, { runs: number; minutes: number }> = {};

      for (const row of await dayRows(ctx.installationId, `by-${view}`)) {
        const total = (totals[row.subject] ??= { runs: 0, minutes: 0 });
        total.runs += row.count;
        total.minutes += row.runMs / MINUTE;
      }

      return totals;
    };

    expect(await by("person")).toEqual({
      ana: { runs: 1, minutes: 10 },
      sam: { runs: 1, minutes: 3 },
      "": { runs: 2, minutes: 0.5 },
    });
    expect(await by("trigger")).toEqual({
      push: { runs: 1, minutes: 10 },
      pull_request: { runs: 1, minutes: 3 },
      "": { runs: 2, minutes: 0.5 },
    });
    expect(await by("branch")).toMatchObject({ feature: { runs: 1 }, main: { runs: 1 } });
    // Workflows fall back to the job's own workflow name.
    expect(await by("workflow")).toMatchObject({ CI: { runs: 2 }, Lint: { runs: 2 } });
  });

  test("counts a re-run as its own trigger", async () => {
    const ctx = await connectedWorkspace();
    const id = await runWithJob(ctx, { start: 60, minutes: 2 });
    await rerun(ctx, id, 2, 50);
    await job(ctx, { start: 50, minutes: 2, runId: id, runAttempt: 2 });
    await rollUpSignals(createDb(env.DB), ctx.installationId);
    const rows = await dayRows(ctx.installationId, "by-trigger");
    expect(rows.map((row) => [row.subject, row.count]).sort()).toEqual([
      ["pull_request", 1],
      ["rerun", 1],
    ]);
  });

  test("writes only the rows that changed, so running twice counts once", async () => {
    const ctx = await connectedWorkspace();
    await shortJobs(ctx, 2);
    const db = createDb(env.DB);
    expect(await rollUpSignals(db, ctx.installationId)).toBeGreaterThan(0);
    expect(await rollUpSignals(db, ctx.installationId)).toBe(0);
    expect(sum(await dayRows(ctx.installationId, "total")).count).toBe(2);
    await shortJobs(ctx, 1);
    expect(await rollUpSignals(db, ctx.installationId)).toBeGreaterThan(0);
    expect(sum(await dayRows(ctx.installationId, "total")).count).toBe(3);
  });

  test("deletes the rows whose jobs are gone", async () => {
    const ctx = await connectedWorkspace();
    await shortJobs(ctx, 2);
    const db = createDb(env.DB);
    await rollUpSignals(db, ctx.installationId);
    await db
      .delete(schema.jobTiming)
      .where(eq(schema.jobTiming.installationId, ctx.installationId));
    await rollUpSignals(db, ctx.installationId);
    expect(await dayRows(ctx.installationId, "total")).toEqual([]);
  });
});

describe("enqueueSignalRollups", () => {
  test("queues installations that finished a job in the last two hours", async () => {
    const active = await connectedWorkspace();
    await shortJobs(active, 1);
    const idle = await connectedWorkspace();
    const queued: InstallationTask[] = [];

    const queue = {
      sendBatch: async (messages: { body: InstallationTask }[]) => {
        queued.push(...messages.map((message) => message.body));
      },
    } as unknown as Queue<InstallationTask>;

    await enqueueSignalRollups({ ...env, INSTALLATION_TASKS: queue }, NOW);
    expect(queued).toContainEqual({ kind: "signals", installationId: active.installationId });
    expect(queued).not.toContainEqual({ kind: "signals", installationId: idle.installationId });
  });
});

describe("GET /api/signals", () => {
  test("lists signals over the threshold with their rows, the most time first", async () => {
    const ctx = await connectedWorkspace();
    await runWithJob(ctx, { start: 300, minutes: 120 });
    await runWithJob(ctx, { start: 280, minutes: 20 });
    // 3 short jobs: well under the 30-minute floor, so not listed.
    await shortJobs(ctx, 3);
    await rollUpSignals(createDb(env.DB), ctx.installationId);

    const body = await report(ctx.cookie);
    expect(body.days).toBe(7);
    expect(body.totals.jobs).toBe(5);
    expect(body.signals.map((signal) => signal.id)).toEqual(["no-concurrency"]);
    expect(body.signals[0]).toMatchObject({
      area: "cost",
      count: 1,
      minutes: 100,
      rows: [{ repository: "acme/app", subject: "CI", count: 1, minutes: 100 }],
    });
  });

  test("breaks down every job, summing repos from the workflow view", async () => {
    const ctx = await connectedWorkspace();
    await runWithJob(ctx, { start: 60, minutes: 30, startedByLogin: "ana" });
    await runWithJob(ctx, { start: 40, minutes: 10, startedByLogin: "sam" });
    await shortJobs(ctx, 2);
    await rollUpSignals(createDb(env.DB), ctx.installationId);

    const { breakdown } = await report(ctx.cookie);

    if (!breakdown) throw new Error("no breakdown");
    expect(breakdown.person).toMatchObject({
      rows: [
        { name: "ana", repository: null, runs: 1, minutes: 30 },
        { name: "sam", runs: 1, minutes: 10 },
      ],
      other: { runs: 2 },
    });
    expect(breakdown.repository).toMatchObject({
      rows: [{ name: "acme/app", runs: 4, minutes: 41 }],
      other: null,
    });
    expect(breakdown.workflow.rows[0]).toMatchObject({
      name: "CI",
      repository: "acme/app",
      workflowPath: ".github/workflows/ci.yml",
      runs: 2,
    });
  });

  test("leaves the breakdown out with breakdown=0, keeping the signals", async () => {
    const ctx = await connectedWorkspace();
    await runWithJob(ctx, { start: 60, minutes: 30, startedByLogin: "ana" });
    await shortJobs(ctx, 2);
    await rollUpSignals(createDb(env.DB), ctx.installationId);

    const full = await report(ctx.cookie);
    const only = await report(ctx.cookie, "&breakdown=0");
    expect(only).not.toHaveProperty("breakdown");
    expect(only.signals).toEqual(full.signals);
    expect(only.totals).toEqual(full.totals);
  });

  test("narrows the page to a filter's runs, worked out on the spot", async () => {
    const ctx = await connectedWorkspace();
    // ana's two runs on one branch: the older kept going 40 minutes past the newer push.
    await runWithJob(ctx, { start: 120, minutes: 60, startedByLogin: "ana" });
    await runWithJob(ctx, { start: 100, minutes: 30, startedByLogin: "ana" });
    await runWithJob(ctx, { start: 50, minutes: 20, startedByLogin: "sam", headBranch: "b" });
    await rollUpSignals(createDb(env.DB), ctx.installationId);

    const ana = await report(ctx.cookie, "&person=ana");
    expect(ana.totals).toMatchObject({ jobs: 2, minutes: 90 });
    expect(ana.signals.map((signal) => signal.id)).toEqual(["no-concurrency"]);
    expect(ana.breakdown?.person.rows.map((row) => row.name)).toEqual(["ana"]);
    expect(ana.breakdown?.branch.rows).toMatchObject([{ name: "feature", runs: 2 }]);

    const sam = await report(ctx.cookie, "&person=sam");
    expect(sam.totals).toMatchObject({ jobs: 1, minutes: 20 });
    expect(sam.signals).toEqual([]);
    // Triggers match the Breakdown's: re-runs are their own.
    expect((await report(ctx.cookie, "&trigger=rerun")).totals.jobs).toBe(0);
    expect((await report(ctx.cookie, "&trigger=pull_request")).totals.jobs).toBe(3);
  });

  test("gives a filter's minutes per day against the range before", async () => {
    const ctx = await connectedWorkspace();
    await runWithJob(ctx, { start: 60, minutes: 30, startedByLogin: "ana" });
    // Ten days ago: in the week before this one.
    await runWithJob(ctx, { start: 10 * 24 * 60, minutes: 12, startedByLogin: "ana" });
    await rollUpSignals(createDb(env.DB), ctx.installationId);

    const { trend } = await report(ctx.cookie, "&person=ana");
    const total = (minutes: number[] = []) => minutes.reduce((sum, each) => sum + each, 0);
    expect(trend?.minutes).toHaveLength(7);
    expect(total(trend?.minutes)).toBe(30);
    expect(trend?.previous).toHaveLength(7);
    expect(total(trend?.previous ?? [])).toBe(12);
    expect((await report(ctx.cookie, "&repo=acme/app&workflow=CI")).trend?.minutes).toContain(30);
    // Two views at once have no rollup rows to read.
    expect((await report(ctx.cookie, "&person=ana&branch=feature")).trend).toBeNull();
    expect((await report(ctx.cookie)).trend).toBeUndefined();
    // Nothing rolled up before the range: nothing to compare with.
    const fresh = await connectedWorkspace();
    await runWithJob(fresh, { start: 60, minutes: 30, startedByLogin: "ana" });
    await rollUpSignals(createDb(env.DB), fresh.installationId);
    expect((await report(fresh.cookie, "&person=ana")).trend?.previous).toBeNull();
  });

  test("breaks pull request runs down by the folders they changed, and filters by one", async () => {
    const ctx = await connectedWorkspace();
    await runWithJob(ctx, { start: 300, minutes: 30, pullRequestNumber: 1, headBranch: "a" });
    await runWithJob(ctx, { start: 200, minutes: 10, pullRequestNumber: 2, headBranch: "b" });
    // A push to main has no pull request, so no folders.
    await runWithJob(ctx, { start: 100, minutes: 5, event: "push", headBranch: "main" });
    await prFiles(ctx, 1, ["apps/web", "docs"]);
    await prFiles(ctx, 2, ["apps/web"]);
    await rollUpSignals(createDb(env.DB), ctx.installationId);

    const { breakdown } = await report(ctx.cookie);
    // Each run counts in full under every folder it changed.
    expect(breakdown?.path).toEqual({
      rows: [
        {
          name: "apps/web",
          repository: "acme/app",
          workflowPath: null,
          runs: 2,
          minutes: 40,
          cost: expect.any(Number),
        },
        {
          name: "docs",
          repository: "acme/app",
          workflowPath: null,
          runs: 1,
          minutes: 30,
          cost: expect.any(Number),
        },
      ],
      other: null,
    });

    const docs = await report(ctx.cookie, "&repo=acme/app&path=docs");
    expect(docs.totals).toMatchObject({ jobs: 1, minutes: 30 });
    expect(docs.trend?.minutes).toContain(30);
    expect((await report(ctx.cookie, "&repo=acme/app&path=apps/web")).totals.jobs).toBe(2);
  });

  test("counts runs of pull requests that only changed docs, whatever their title", async () => {
    const ctx = await connectedWorkspace();
    await runWithJob(ctx, { start: 300, minutes: 40, pullRequestNumber: 1, headBranch: "a" });
    // Titled as docs, but its files say otherwise.
    await runWithJob(ctx, {
      start: 200,
      minutes: 40,
      pullRequestNumber: 2,
      headBranch: "b",
      displayTitle: "docs: and a fix",
    });
    // No files read: the title still counts.
    await runWithJob(ctx, { start: 100, minutes: 40, headBranch: "c", displayTitle: "docs: typo" });
    await prFiles(ctx, 1, ["docs"], true);
    await prFiles(ctx, 2, ["docs", "src"]);
    await rollUpSignals(createDb(env.DB), ctx.installationId);

    const docs = (await report(ctx.cookie)).signals.find((signal) => signal.id === "docs-changes");
    expect(docs).toMatchObject({ count: 2, minutes: 80 });
  });

  test("keeps a filtered page to the days single jobs cover", async () => {
    const ctx = await connectedWorkspace();
    const res = await testing.call(env, "/signals?days=90&repo=acme/app", ctx.cookie);
    expect(((await res.json()) as SignalsReport).days).toBe(30);
  });

  test("is empty before the first rollup", async () => {
    const ctx = await connectedWorkspace();
    const empty = { rows: [], other: null };
    expect(await report(ctx.cookie)).toEqual({
      days: 7,
      totals: { jobs: 0, minutes: 0, cost: 0 },
      signals: [],
      breakdown: {
        person: empty,
        workflow: empty,
        branch: empty,
        trigger: empty,
        path: empty,
        repository: empty,
      },
    });
  });
});

describe("GET /api/signals/runs", () => {
  async function runs(cookie: string, query: string) {
    const res = await testing.call(env, `/signals/runs?days=7&in=acme/app&${query}`, cookie);
    expect(res.status).toBe(200);

    return (await res.json()) as SignalRunsReport;
  }

  test("lists the runs behind a run signal's row, newest first", async () => {
    const ctx = await connectedWorkspace();

    const older = await runWithJob(ctx, {
      start: 120,
      minutes: 60,
      startedByLogin: "ana",
      displayTitle: "Add search",
    });

    await runWithJob(ctx, { start: 100, minutes: 30 });

    const body = await runs(ctx.cookie, "signal=no-concurrency&subject=CI");
    expect(body).toMatchObject({
      days: 7,
      total: 1,
      runs: [
        {
          runId: older,
          runAttempt: 1,
          jobId: null,
          repository: "acme/app",
          workflow: "CI",
          title: "Add search",
          actor: "ana",
          branch: "feature",
          runMs: 40 * MINUTE,
        },
      ],
    });
    // Another subject, or a filter that leaves the run out, lists nothing.
    expect((await runs(ctx.cookie, "signal=no-concurrency&subject=Deploy")).total).toBe(0);
    expect((await runs(ctx.cookie, "signal=no-concurrency&subject=CI&person=sam")).total).toBe(0);
  });

  test("names the job behind a job signal's row", async () => {
    const ctx = await connectedWorkspace();
    await job(ctx, { start: 30, minutes: 2, waited: 5 });
    await job(ctx, { start: 20, minutes: 2, waited: 0.5 });
    const body = await runs(ctx.cookie, "signal=queue-waits&subject=ubuntu-latest");
    expect(body.total).toBe(1);
    expect(body.runs[0]).toMatchObject({ runMs: 5 * MINUTE, title: null });
    expect(body.runs[0]!.jobId).toBe(body.runs[0]!.runId);
  });

  test("rejects a signal it doesn't know", async () => {
    const ctx = await connectedWorkspace();
    const res = await testing.call(env, "/signals/runs?signal=nope&in=a&subject=b", ctx.cookie);
    expect(res.status).toBe(400);
  });
});
