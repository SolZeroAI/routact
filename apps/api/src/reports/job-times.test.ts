import { environmentFor } from "./environments.ts";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  confidence,
  type JobTimesReport,
  quantile,
  SAMPLE_CAP,
  type Stat,
  statOf,
  typicalJobTime,
  typicalJobTimes,
  typicalKey,
  versusBaseline,
  windowQuery,
} from "./job-times.ts";
import { claimRunnerJobs, recordJobTiming } from "../ingest/job-timings.ts";
import { findInstallationAndWorkspace } from "../github/installations.ts";
import { setJobMachine } from "../ingest/jobs.ts";
import * as testing from "../testing.ts";

/** Records a job's timing after reading its installation, like the webhook queue does. */
async function recordTiming(db: Db, message: Parameters<typeof recordJobTiming>[1]) {
  return recordJobTiming(
    db,
    message,
    await findInstallationAndWorkspace(db, message.installationId!),
  );
}

describe("environmentFor details", () => {
  test.each([
    [["self-hosted"], "Default", ""],
    [["self-hosted"], null, ""],
    [["self-hosted"], "Mac minis", "Runner group: Mac minis"],
    [["gpu-runner"], "Default", "Self-hosted"],
    [["gpu-runner"], null, "Unrecognized label"],
    [["ubuntu-latest"], "GitHub Actions", "GitHub-hosted"],
  ])("%j in %s reads %j", (labels, group, detail) => {
    expect(environmentFor(labels, group, null).detail).toBe(detail);
  });
});

describe("environmentFor", () => {
  test.each([
    [["ubuntu-latest"], "GitHub Actions", null, "github:linux-2-core", "ubuntu-latest"],
    [["ubuntu-24.04"], null, null, "github:linux-2-core", "ubuntu-latest"],
    [["macos-15"], null, null, "github:macos", "macOS"],
    [
      ["ubuntu-latest-8-cores"],
      "GitHub Actions",
      null,
      "github:ubuntu-latest-8-cores",
      "ubuntu-latest-8-cores",
    ],
    [["kinhin-relay-container"], "Default Public", null, "container", "Cloudflare Container"],
    [
      ["blacksmith-2vcpu-ubuntu-2404"],
      null,
      null,
      "blacksmith:blacksmith-2vcpu-ubuntu-2404",
      "blacksmith-2vcpu-ubuntu-2404",
    ],
    [["rr-0123456789ab"], "Default", "m1", "machine:m1", "Machine"],
    [["rr-0123456789ab"], "Default", null, "self-hosted:default", "Self-hosted"],
    [["self-hosted", "linux"], null, null, "self-hosted:default", "Self-hosted"],
    [["self-hosted", "linux"], "", null, "self-hosted:default", "Self-hosted"],
    [["windows-11-arm"], null, null, "github:windows-arm-2-core", "windows-11-arm"],
    [["macos-15-intel"], null, null, "github:macos", "macOS"],
    [["ubuntu-26.04"], null, null, "github:linux-2-core", "ubuntu-latest"],
    [
      ["depot-ubuntu-24.04-8"],
      "Default",
      null,
      "depot:depot-ubuntu-24.04-8",
      "depot-ubuntu-24.04-8",
    ],
    [
      ["namespace-profile-integration-tests"],
      "Default",
      null,
      "namespace:namespace-profile-integration-tests",
      "namespace-profile-integration-tests",
    ],
    [
      ["warp-ubuntu-latest-x64-2x"],
      "Default",
      null,
      "warpbuild:warp-ubuntu-latest-x64-2x",
      "warp-ubuntu-latest-x64-2x",
    ],
    [
      ["ubicloud-standard-4-arm"],
      null,
      null,
      "ubicloud:ubicloud-standard-4-arm",
      "ubicloud-standard-4-arm",
    ],
    [
      ["runs-on=123456/runner=2cpu-linux-x64/spot=false"],
      "Default",
      null,
      "runs-on:2cpu-linux-x64",
      "2cpu-linux-x64",
    ],
    [["runs-on=123456", "family=m8"], "Default", null, "runs-on:custom", "custom"],
    // Labels nothing recognises are Other, wherever the runner sat.
    [["gpu-a10"], "Default", null, "other:gpu-a10", "gpu-a10"],
    [["mystery"], null, null, "other:mystery", "mystery"],
  ] as const)("%j in %s on machine %s is %s", (labels, group, machine, key, label) => {
    expect(environmentFor([...labels], group, machine)).toMatchObject({ key, label });
  });

  test.each([
    [["ubuntu-latest"], "GitHub Actions", { vcpus: 2, memoryGb: 8 }],
    [["ubuntu-latest-8-cores"], "GitHub Actions", { vcpus: 8 }],
    [["kinhin-relay-container"], "Default Public", { vcpus: 0.5, memoryGb: 4 }],
    [["blacksmith-4vcpu-ubuntu-2404"], null, { vcpus: 4 }],
    [["runs-on=123456/runner=2cpu-linux-x64/spot=false"], "Default", { vcpus: 2 }],
    [["macos-15"], null, undefined],
    [["namespace-profile-integration-tests"], "Default", undefined],
    [["self-hosted", "linux"], null, undefined],
    [["mystery"], null, undefined],
  ] as const)("%j in %s is %j", (labels, group, size) => {
    expect(environmentFor([...labels], group, null).size).toEqual(size);
  });
});

describe("stats", () => {
  test("quantiles interpolate", () => {
    expect(quantile([], 0.5)).toBeNull();
    expect(quantile([10], 0.9)).toBe(10);
    expect(quantile([10, 20, 30, 40], 0.5)).toBe(25);
    expect(quantile([0, 100], 0.9)).toBe(90);
  });

  test("confidence follows the sample size", () => {
    expect([0, 1, 4, 5, 19, 20].map(confidence)).toEqual([
      "none",
      "few",
      "few",
      "low",
      "low",
      "ok",
    ]);
  });

  test("keeps the newest runs and compares them with the window before", () => {
    // 60 runs, one a minute: the newest 30 took 20s, the older 30 took 10s.
    const samples = Array.from({ length: 60 }, (_, i) => ({
      completedAt: 1_000_000 - i * 60_000,
      runMs: i < 30 ? 20_000 : 10_000,
      waitMs: 1_000,
    }));

    const stat = statOf({ runs: 64, successes: 60, samples });
    expect(stat).toMatchObject({ runs: 64, successes: 60, samples: SAMPLE_CAP, waitMs: 1_000 });
    // The cap drops the 10 oldest 10s runs: 30 at 20s, 20 at 10s.
    expect(stat.medianMs).toBe(20_000);
    // No window before, no trend.
    expect(stat.trend).toBeNull();

    const before = (runMs: number, count: number) => ({
      runs: count,
      successes: count,
      samples: Array.from({ length: count }, (_, i) => ({ completedAt: i, runMs, waitMs: null })),
    });

    expect(statOf({ runs: 64, successes: 60, samples }, before(10_000, 8)).trend).toBe(1);
    expect(statOf({ runs: 64, successes: 60, samples }, before(25_000, 8)).trend).toBe(-0.2);
    // Under FEW_RUNS before: too few to compare.
    expect(statOf({ runs: 64, successes: 60, samples }, before(10_000, 4)).trend).toBeNull();
  });

  const median = (medianMs: number, samples = 20) => ({
    ...statOf({ runs: 0, successes: 0, samples: [] }),
    medianMs,
    samples,
  });

  test("compares environments only on jobs both ran enough", () => {
    const jobs: Record<string, Stat>[] = [
      // Twice as fast on one, twice as slow on another: even.
      { base: median(100), mac: median(50) },
      { base: median(100), mac: median(200) },
      // Too few runs on the Mac: left out.
      { base: median(100), mac: median(10, 3) },
      // Never ran on the Mac.
      { base: median(100) },
    ];

    // Two shared jobs aren't enough to compare.
    expect(versusBaseline(jobs, "mac", "base")).toBeNull();
    jobs.push({ base: median(100), mac: median(100) });
    expect(versusBaseline(jobs, "mac", "base")).toEqual({ ratio: 1, sharedJobs: 3 });
    expect(versusBaseline([{ base: median(100) }], "mac", "base")).toBeNull();
  });

  test("an outlier job doesn't swing the comparison", () => {
    const jobs: Record<string, Stat>[] = [
      { base: median(100), mac: median(50) },
      { base: median(100), mac: median(50) },
      // A job that happens to be 20× slower on the Mac.
      { base: median(100), mac: median(2000) },
    ];

    expect(versusBaseline(jobs, "mac", "base")).toEqual({ ratio: 0.5, sharedJobs: 3 });
  });
});

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

let workspaces = 0;
let jobIds = 900_000;
const HOUR = 3_600_000;

async function connectedWorkspace() {
  workspaces += 1;
  const { cookie: signedIn } = await testing.signIn(env);

  const { workspace, cookie } = await testing.createWorkspace(
    env,
    signedIn,
    `Times ${workspaces}`,
    `times-${workspaces}`,
  );

  const installationId = 7000 + workspaces;
  await createDb(env.DB)
    .insert(schema.githubInstallation)
    .values({
      id: installationId,
      accountId: installationId,
      accountLogin: `times-org-${workspaces}`,
      accountType: "Organization",
    });
  await testing.useInstallation(env, workspace.id, installationId);

  return { cookie, installationId, workspaceId: workspace.id, repositoryId: installationId * 10 };
}

type Timing = typeof schema.jobTiming.$inferInsert;

// A finished job: `seconds` long, ending `hoursAgo` hours ago, queued 5s before it started.
function timing(
  installationId: number,
  seconds: number,
  { hoursAgo = 1, ...job }: Partial<Timing> & { hoursAgo?: number } = {},
): Timing {
  jobIds += 1;
  const completed = Date.now() - hoursAgo * HOUR;

  return {
    id: jobIds,
    installationId,
    repositoryId: installationId * 10,
    repositoryFullName: "acme/app",
    runId: jobIds,
    runAttempt: 1,
    workflowName: "CI",
    name: "lint",
    labels: ["ubuntu-latest"],
    conclusion: "success",
    runnerName: "runner",
    runnerGroupName: "GitHub Actions",
    queuedAt: new Date(completed - seconds * 1000 - 5000),
    startedAt: new Date(completed - seconds * 1000),
    completedAt: new Date(completed),
    ...job,
  };
}

async function insert(rows: Timing[]) {
  const db = createDb(env.DB);

  // D1 caps bound parameters per statement.
  for (let i = 0; i < rows.length; i += 5)
    await db.insert(schema.jobTiming).values(rows.slice(i, i + 5));
}

async function report(cookie: string, query = "") {
  const res = await testing.call(env, `/job-times${query}`, cookie);

  if (res.status !== 200) throw new Error(await res.text());

  return (await res.json()) as JobTimesReport;
}

describe("job times report", () => {
  test("times each job per environment and folds matrix legs", async () => {
    const { cookie, installationId, workspaceId } = await connectedWorkspace();
    const db = createDb(env.DB);

    const [machine] = await db
      .insert(schema.machine)
      .values({
        id: `times-mac-${installationId}`,
        workspaceId,
        name: "Zach's MacBook Pro",
        deviceModel: "MacBook Pro",
        chip: "Apple M3 Max",
      })
      .returning();

    const rows: Timing[] = [];

    for (let i = 0; i < 6; i += 1) {
      // Linux runs: lint 40s, test legs 180s and 200s, all in one run.
      const runId = 100 + i;
      rows.push(timing(installationId, 40, { runId, hoursAgo: i + 1 }));
      rows.push(timing(installationId, 180, { runId, name: "test (node 22)", hoursAgo: i + 1 }));
      rows.push(timing(installationId, 200, { runId, name: "test (node 24)", hoursAgo: i + 1 }));
      // The pick job of that run: left out.
      rows.push(
        timing(installationId, 3, {
          runId,
          name: "pick",
          labels: ["kinhin-relay"],
          hoursAgo: i + 1,
        }),
      );
      // Mac runs of lint, on a route's label.
      rows.push(
        timing(installationId, 10, {
          runId: 200 + i,
          labels: ["rr-0123456789ab"],
          runnerGroupName: "Default",
          machineId: machine.id,
          hoursAgo: i + 1,
        }),
      );
    }

    // A failure: counted as a run, not in the times. A skipped job: not counted at all.
    rows.push(timing(installationId, 5, { conclusion: "failure" }));
    rows.push(timing(installationId, 0, { conclusion: "skipped" }));
    // Out of the 14-day window.
    rows.push(timing(installationId, 999, { hoursAgo: 15 * 24 }));
    // A run split between Linux and a container.
    rows.push(timing(installationId, 40, { runId: 300 }));
    rows.push(
      timing(installationId, 20, {
        runId: 300,
        name: "oxlint",
        labels: ["kinhin-relay-container"],
      }),
    );
    await insert(rows);

    const result = await report(cookie);
    expect(result).toMatchObject({
      days: 14,
      sampleCap: SAMPLE_CAP,
      baseline: "github:linux-2-core",
    });
    const linux = result.environments.find((env) => env.key === "github:linux-2-core");
    const mac = result.environments.find((env) => env.key === `machine:${machine.id}`);
    expect(linux?.stat).toMatchObject({ runs: 20, successes: 19 });
    expect(mac).toMatchObject({
      label: "Zach's MacBook Pro",
      detail: "MacBook Pro · Apple M3 Max",
      machine: { source: "connect", model: "MacBook Pro" },
    });
    expect(mac?.stat).toMatchObject({
      runs: 6,
      medianMs: 10_000,
      waitMs: 5_000,
      confidence: "low",
    });
    // Lint is the only shared job, too few to compare.
    expect(mac?.versus).toBeNull();

    expect(result.workflows).toHaveLength(1);
    const [ci] = result.workflows;
    expect(ci.jobs.map((job) => job.name)).toEqual(["lint", "test", "oxlint"]);
    const test = ci.jobs[1];
    expect(test.legs?.map((leg) => leg.name)).toEqual(["test (node 22)", "test (node 24)"]);
    expect(test.byEnvironment["github:linux-2-core"]).toMatchObject({
      samples: 12,
      medianMs: 190_000,
    });
    const lint = ci.jobs[0].byEnvironment;
    expect(lint["github:linux-2-core"]).toMatchObject({ runs: 8, successes: 7, medianMs: 40_000 });

    const machines = await testing.call(env, "/job-times/machines", cookie);
    const { machines: byMachine } = (await machines.json()) as { machines: Record<string, Stat> };
    expect(byMachine).toEqual({
      [machine.id]: expect.objectContaining({ runs: 6, medianMs: 10_000 }),
    });
  });

  test("counts jobs no runner picked up against where they were sent", async () => {
    const { cookie, installationId } = await connectedWorkspace();

    const missed = (minutes: number, job: Partial<Timing> = {}) => {
      const row = timing(installationId, 0);
      const completed = row.completedAt!.getTime();

      return {
        ...row,
        conclusion: "cancelled",
        runnerName: null,
        startedAt: null,
        queuedAt: new Date(completed - minutes * 60_000),
        ...job,
      };
    };

    await insert([
      timing(installationId, 30),
      timing(installationId, 30),
      timing(installationId, 30),
      // Waited long enough to count, on GitHub-hosted and on a provider that never ran anything.
      missed(30),
      missed(15, { labels: ["depot-ubuntu-24.04"] }),
      // A short wait (a concurrency cancel), a skipped job and a pick: never missed.
      missed(2),
      missed(30, { conclusion: "skipped" }),
      missed(30, { labels: ["kinhin-relay"] }),
    ]);
    const { environments } = await report(cookie);
    const byKey = Object.fromEntries(environments.map((e) => [e.key, e]));
    expect(byKey["github:linux-2-core"]).toMatchObject({ stat: { runs: 3 }, missed: 1 });
    expect(byKey["depot:depot-ubuntu-24.04"]).toMatchObject({ stat: { runs: 0 }, missed: 1 });
  });

  test("trends against the window before, only while it's still kept", async () => {
    const { cookie, installationId } = await connectedWorkspace();

    const runs = (seconds: number, fromHours: number, name = "build") =>
      Array.from({ length: 6 }, (_, i) =>
        timing(installationId, seconds, { name, hoursAgo: fromHours + i }),
      );

    await insert([
      ...runs(20, 1),
      // The 7 days before: half as long.
      ...runs(10, 8 * 24),
      // Ran before, too few times now.
      ...runs(10, 8 * 24, "lint"),
      timing(installationId, 10, { name: "lint" }),
    ]);
    const week = await report(cookie, "?days=7");
    expect(week.trend).toBe(true);
    const jobs = week.workflows.flatMap((row) => row.jobs);

    const trend = (name: string) =>
      jobs.find((job) => job.name === name)?.byEnvironment["github:linux-2-core"]?.trend;

    expect(trend("build")).toBe(1);
    expect(trend("lint")).toBeNull();
    // 45 days back plus 45 before is past what job_timing keeps.
    const month = await report(cookie, "?days=45");
    expect(month.trend).toBe(false);
    expect(
      month.workflows
        .flatMap((row) => row.jobs)
        .every((job) => Object.values(job.byEnvironment).every((stat) => stat.trend === null)),
    ).toBe(true);
  });

  test("reads only the workspace's window, once", async () => {
    const mine = await connectedWorkspace();
    const other = await connectedWorkspace();
    const rows: Timing[] = [];

    for (let i = 0; i < 30; i += 1) {
      rows.push(timing(mine.installationId, 30, { name: `job ${i % 3}` }));
      // Older than the window, and another workspace's: never read.
      rows.push(timing(mine.installationId, 30, { hoursAgo: 20 * 24 }));
      rows.push(timing(other.installationId, 30));
      rows.push(timing(other.installationId, 30));
    }

    await insert(rows);
    const db = createDb(env.DB);
    const since = new Date(Date.now() - 14 * 24 * HOUR);

    const read = async () => {
      return (await db.run(windowQuery(mine.workspaceId, since))).meta.rows_read;
    };

    const before = await read();
    // 2 to 3 per row in the window (the index range plus the GROUP BY sorter).
    expect(before).toBeLessThan(4 * 30);
    // More rows outside the window don't change what's read.
    await insert(
      rows
        .filter((row) => row.installationId !== mine.installationId)
        .map((row) => ({ ...row, id: (jobIds += 1) })),
    );
    expect(await read()).toEqual(before);
  });

  test("one job's runs, legs included, newest first", async () => {
    const { cookie, installationId, repositoryId } = await connectedWorkspace();
    await insert([
      timing(installationId, 10, { name: "test (a)", hoursAgo: 3 }),
      timing(installationId, 20, { name: "test (b)", hoursAgo: 2 }),
      timing(installationId, 30, { name: "testing", hoursAgo: 1 }),
      timing(installationId, 40, { name: "test (c)", conclusion: "failure", hoursAgo: 4 }),
    ]);

    const res = await testing.call(
      env,
      `/job-times/runs?repositoryId=${repositoryId}&workflow=CI&name=test&matrix=true`,
      cookie,
    );

    expect(res.status).toBe(200);

    const { runs } = (await res.json()) as {
      runs: { conclusion: string; startedAt: number; completedAt: number; environment: string }[];
    };

    expect(runs.map((run) => (run.completedAt - run.startedAt) / 1000)).toEqual([20, 10, 40]);
    expect(runs[2].conclusion).toBe("failure");
    expect(new Set(runs.map((run) => run.environment))).toEqual(new Set(["github:linux-2-core"]));
    // Another workspace can't read them.
    const { cookie: stranger } = await connectedWorkspace();

    const theirs = await testing.call(
      env,
      `/job-times/runs?repositoryId=${repositoryId}&workflow=CI&name=test&matrix=true`,
      stranger,
    );

    expect(((await theirs.json()) as { runs: unknown[] }).runs).toHaveLength(0);
  });

  test("puts a job on the added GitHub runner that took it", async () => {
    const { installationId, workspaceId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const repositoryId = installationId * 10;
    await db.insert(schema.machine).values([
      // A repo-level runner on this repo, and one with the same name on another repo.
      {
        id: `gh-${installationId}`,
        workspaceId,
        name: "mighty-m1",
        source: "github",
        installationId,
        githubRepositoryId: repositoryId,
      },
      {
        id: `gh-other-${installationId}`,
        workspaceId,
        name: "elsewhere",
        source: "github",
        installationId,
        githubRepositoryId: repositoryId + 1,
      },
    ]);

    const record = async (runnerName: string, runnerGroupName: string) => {
      jobIds += 1;
      const now = Date.now();
      await recordTiming(db, {
        event: "workflow_job",
        deliveryId: `added-${jobIds}`,
        action: "completed",
        installationId,
        receivedAt: new Date(now).toISOString(),
        repository: { id: repositoryId, fullName: "acme/app" },
        job: {
          id: jobIds,
          runId: jobIds,
          runAttempt: 1,
          name: "lint",
          workflowName: "CI",
          status: "completed",
          conclusion: "success",
          labels: ["self-hosted", "macOS"],
          headBranch: "main",
          headSha: "abc",
          runnerName,
          runnerGroupName,
          createdAt: new Date(now - 20_000).toISOString(),
          startedAt: new Date(now - 15_000).toISOString(),
          completedAt: new Date(now).toISOString(),
        },
      });
      const row = await db.query.jobTiming.findFirst({ where: (t, { eq }) => eq(t.id, jobIds) });

      return row?.machineId ?? null;
    };

    expect(await record("mighty-m1", "Default")).toBe(`gh-${installationId}`);
    expect(await record("elsewhere", "Default")).toBeNull();
    expect(await record("someone-else", "Default")).toBeNull();
  });

  test("a job cancelled before any runner took it has no runner", async () => {
    const { installationId } = await connectedWorkspace();
    const db = createDb(env.DB);
    jobIds += 1;
    const now = Date.now();
    // GitHub's payload for it: an empty runner name and group, and started_at set anyway.
    await recordTiming(db, {
      event: "workflow_job",
      deliveryId: `empty-${jobIds}`,
      action: "completed",
      installationId,
      receivedAt: new Date(now).toISOString(),
      repository: { id: installationId * 10, fullName: "acme/app" },
      job: {
        id: jobIds,
        runId: jobIds,
        runAttempt: 1,
        name: "test",
        workflowName: "CI",
        status: "completed",
        conclusion: "cancelled",
        labels: ["self-hosted"],
        headBranch: "main",
        headSha: "abc",
        runnerName: "",
        runnerGroupName: "",
        createdAt: new Date(now - 600_000).toISOString(),
        startedAt: new Date(now - 600_000).toISOString(),
        completedAt: new Date(now).toISOString(),
      },
    });
    const row = await db.query.jobTiming.findFirst({ where: (t, { eq }) => eq(t.id, jobIds) });
    expect(row).toMatchObject({ runnerName: null, runnerGroupName: null });
  });

  test("adding a runner claims the jobs it already ran", async () => {
    const { installationId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const repositoryId = installationId * 10;

    const mine = timing(installationId, 30, {
      labels: ["self-hosted"],
      runnerName: "mighty-m1",
      runnerGroupName: "Default",
    });

    const otherRepo = timing(installationId, 30, {
      labels: ["self-hosted"],
      runnerName: "mighty-m1",
      runnerGroupName: "Default",
      repositoryId: repositoryId + 1,
    });

    const hosted = timing(installationId, 30, { runnerName: "mighty-m1" });
    await insert([mine, otherRepo, hosted]);
    await claimRunnerJobs(db, {
      id: "m-claim",
      installationId,
      name: "mighty-m1",
      githubRepositoryId: repositoryId,
    });

    const rows = await db.query.jobTiming.findMany({
      where: (t, { inArray }) => inArray(t.id, [mine.id!, otherRepo.id!, hosted.id!]),
    });

    const byId = new Map(rows.map((row) => [row.id, row.machineId]));
    expect(byId.get(mine.id!)).toBe("m-claim");
    expect(byId.get(otherRepo.id!)).toBeNull();
    expect(byId.get(hosted.id!)).toBeNull();
  });

  test("records the queued time and the routed machine", async () => {
    const { installationId, workspaceId } = await connectedWorkspace();
    const db = createDb(env.DB);
    await db
      .insert(schema.machine)
      .values({ id: `rec-${installationId}`, workspaceId, name: "box" });
    jobIds += 1;
    const jobId = jobIds;
    await db.insert(schema.workflowJob).values({
      id: jobId,
      installationId,
      repositoryId: installationId * 10,
      repositoryFullName: "acme/app",
      runId: jobId,
      runAttempt: 1,
      kind: "job",
      name: "lint",
      labels: ["rr-0123456789ab"],
      headSha: "abc",
      status: "in_progress",
      machineId: `rec-${installationId}`,
      githubCreatedAt: new Date(),
    });
    const now = Date.now();
    await recordTiming(db, {
      event: "workflow_job",
      deliveryId: `rec-${jobId}`,
      action: "completed",
      installationId,
      receivedAt: new Date(now).toISOString(),
      repository: { id: installationId * 10, fullName: "acme/app" },
      job: {
        id: jobId,
        runId: jobId,
        runAttempt: 1,
        name: "lint",
        workflowName: "CI",
        status: "completed",
        conclusion: "success",
        labels: ["rr-0123456789ab"],
        headBranch: "main",
        headSha: "abc",
        runnerName: "box",
        runnerGroupName: "Default",
        createdAt: new Date(now - 20_000).toISOString(),
        startedAt: new Date(now - 15_000).toISOString(),
        completedAt: new Date(now).toISOString(),
      },
    });
    // The route's webhook handling notes the machine on both rows.
    await setJobMachine(db, jobId, `rec-${installationId}`);
    const row = await db.query.jobTiming.findFirst({ where: (t, { eq }) => eq(t.id, jobId) });
    expect(row).toMatchObject({ machineId: `rec-${installationId}` });
    expect(row?.queuedAt?.getTime()).toBe(now - 20_000);
  });
});

describe("typical job times", () => {
  test("times each job on its environment, leaving out thin ones", async () => {
    const { installationId, workspaceId } = await connectedWorkspace();
    const db = createDb(env.DB);

    const [machine] = await db
      .insert(schema.machine)
      .values({ id: `typical-mac-${installationId}`, workspaceId, name: "studio" })
      .returning();

    const rows: Timing[] = [];

    for (let i = 0; i < 6; i += 1) {
      rows.push(timing(installationId, 40 + i, { hoursAgo: i + 1 }));
      rows.push(
        timing(installationId, 10, {
          labels: ["rr-0123456789ab"],
          runnerGroupName: "Default",
          machineId: machine.id,
          hoursAgo: i + 1,
        }),
      );
    }

    // Under FEW_RUNS on Linux: no typical time.
    for (let i = 0; i < 3; i += 1) rows.push(timing(installationId, 90, { name: "build" }));
    // Failures and old runs don't count.
    rows.push(timing(installationId, 999, { conclusion: "failure" }));
    rows.push(timing(installationId, 999, { hoursAgo: 15 * 24 }));
    await insert(rows);

    const repositoryId = installationId * 10;
    const lint = { repositoryId, workflow: "CI", name: "lint" };
    const linux = { ...lint, environment: "github:linux-2-core" };
    const mac = { ...lint, environment: `machine:${machine.id}` };
    const build = { ...lint, name: "build", environment: "github:linux-2-core" };
    const times = await typicalJobTimes(db, workspaceId, [linux, mac, build]);
    expect(times.get(typicalKey(linux))).toEqual({ medianMs: 42_500, p90Ms: 44_500, samples: 6 });
    expect(times.get(typicalKey(mac))).toEqual({ medianMs: 10_000, p90Ms: 10_000, samples: 6 });
    expect(times.has(typicalKey(build))).toBe(false);

    expect(await typicalJobTime(db, workspaceId, { ...lint, machineId: machine.id })).toEqual({
      medianMs: 10_000,
      p90Ms: 10_000,
      samples: 6,
    });
    expect(await typicalJobTime(db, workspaceId, { ...lint, machineId: "elsewhere" })).toBeNull();
    // Another workspace sees none of it.
    const other = await connectedWorkspace();
    expect((await typicalJobTimes(db, other.workspaceId, [linux])).size).toBe(0);
  });
});
