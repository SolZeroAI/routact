import { runnerClass } from "../reports/runner-rates.ts";
import { JOB_TIMING_RETENTION_DAYS, RAW_RETENTION_DAYS } from "../time.ts";
import type { WebhookMessage, WorkflowJob } from "@kinhin-relay/github-webhooks";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { purgeOldJobTimings, type UsageReport } from "./job-timings.ts";
import type { ArchivedJob } from "./archive.ts";
import * as testing from "../testing.ts";
import { processWebhook } from "./webhook-queue.ts";

vi.mock("../github/github-app.ts", async (original) => ({
  ...(await original<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));

afterEach(() => vi.unstubAllGlobals());

describe("runnerClass", () => {
  test.each([
    [["ubuntu-latest"], null, "linux-2-core"],
    [["ubuntu-24.04"], "GitHub Actions", "linux-2-core"],
    [["ubuntu-24.04-arm"], null, "linux-arm-2-core"],
    [["windows-11-arm"], null, "windows-arm-2-core"],
    [["ubuntu-slim"], null, "linux-1-core"],
    [["windows-latest"], null, "windows-2-core"],
    [["macos-15"], null, "macos"],
    [["macOS-latest"], null, "macos"],
    [["macos-15-intel"], null, "macos"],
    [["xcode-27"], null, "macos"],
    [["ubuntu-26.04-arm"], null, "linux-arm-2-core"],
    [["windows-2025-vs2026"], null, "windows-2-core"],
    [["windows-11-vs2026-arm"], null, "windows-arm-2-core"],
    [["self-hosted", "linux"], null, "self-hosted"],
    [["Kinhin-Relay"], null, "self-hosted"],
    [["rr-0123456789ab"], null, "self-hosted"],
    [["build-box"], "Default", "self-hosted"],
    [["ubuntu-latest-8-cores"], "GitHub Actions", "other"],
    [["build-box"], null, "other"],
  ] as const)("%j in group %s is %s", (labels, group, expected) => {
    expect(runnerClass([...labels], group)).toBe(expected);
  });
});

let env: Env;

beforeAll(async () => {
  env = {
    ...(await testing.createTestEnv()),
    PICK_RUNNER: { getByName: () => ({ start: vi.fn() }) },
  } as unknown as Env;
});

let ids = 0;

async function connectedWorkspace() {
  ids += 1;
  const { cookie: signedIn } = await testing.signIn(env);

  const { workspace, cookie } = await testing.createWorkspace(
    env,
    signedIn,
    `Usage ${ids}`,
    `usage-${ids}`,
  );

  const installationId = 4000 + ids;
  const db = createDb(env.DB);
  await db.insert(schema.githubInstallation).values({
    id: installationId,
    accountId: installationId,
    accountLogin: `usage-org-${ids}`,
    accountType: "Organization",
  });
  await testing.useInstallation(env, workspace.id, installationId);
  await db.insert(schema.githubRepository).values([
    {
      id: installationId * 10,
      installationId,
      fullName: "acme/private",
      private: true,
      githubStateAt: new Date(),
    },
    {
      id: installationId * 10 + 1,
      installationId,
      fullName: "acme/public",
      private: false,
      githubStateAt: new Date(),
    },
  ]);

  return { cookie, installationId, workspaceId: workspace.id };
}

let jobIds = 50_000;

function step(name: string, started: string | null, completed: string | null) {
  const at = (time: string | null) => time && `2026-11-20T${time}Z`;

  return {
    name,
    number: 1,
    conclusion: "success",
    startedAt: at(started),
    completedAt: at(completed),
  };
}

// A finished job that ran for `seconds`, ending an hour ago.
function finished(
  installationId: number,
  seconds: number,
  job: Partial<WorkflowJob> = {},
  repo: "private" | "public" = "private",
): WebhookMessage {
  jobIds += 1;
  const completed = Date.now() - 3_600_000;

  return {
    event: "workflow_job",
    deliveryId: `usage-${jobIds}`,
    action: "completed",
    installationId,
    receivedAt: new Date().toISOString(),
    repository: {
      id: installationId * 10 + (repo === "public" ? 1 : 0),
      fullName: `acme/${repo}`,
    },
    job: {
      id: jobIds,
      runId: jobIds,
      runAttempt: 1,
      name: "check",
      workflowName: "CI",
      status: "completed",
      conclusion: "success",
      labels: ["ubuntu-latest"],
      headBranch: "main",
      headSha: "abc",
      runnerName: "GitHub Actions 1",
      runnerGroupName: "GitHub Actions",
      createdAt: new Date(completed - seconds * 1000 - 5000).toISOString(),
      startedAt: new Date(completed - seconds * 1000).toISOString(),
      completedAt: new Date(completed).toISOString(),
      ...job,
    },
  };
}

async function usage(cookie: string, days = 30) {
  const res = await testing.call(env, `/usage?days=${days}`, cookie);
  expect(res.status).toBe(200);

  return (await res.json()) as UsageReport;
}

describe("usage report", () => {
  test("counts short jobs and the cost of rounding up, for jobs Kinhin Relay didn't route", async () => {
    const { cookie, installationId } = await connectedWorkspace();
    // 2 short Linux jobs (1 billed minute each), one 90s Linux job (2 minutes), one 30s macOS job.
    await processWebhook(env, finished(installationId, 12));
    await processWebhook(env, finished(installationId, 45));
    await processWebhook(env, finished(installationId, 90));
    await processWebhook(env, finished(installationId, 30, { labels: ["macos-latest"] }));
    // Free: a public repo, a self-hosted runner. Not counted: skipped, and never started.
    await processWebhook(env, finished(installationId, 20, {}, "public"));
    await processWebhook(env, finished(installationId, 20, { labels: ["self-hosted"] }));
    await processWebhook(env, finished(installationId, 0, { conclusion: "skipped" }));
    await processWebhook(
      env,
      finished(installationId, 0, { conclusion: "cancelled", startedAt: null, runnerName: null }),
    );

    const report = await usage(cookie);
    expect(report.totals).toMatchObject({
      jobs: 6,
      shortJobs: 5,
      billedMinutes: 7,
      shortBilledMinutes: 5,
      // 4 Linux minutes at $0.006 + 1 macOS minute at $0.062.
      cost: 0.086,
      // 2 short Linux minutes + 1 short macOS minute.
      shortCost: 0.074,
    });
    const linux = report.byRunner.find((row) => row.key === "github:linux-2-core");
    expect(linux).toMatchObject({ jobs: 4, shortJobs: 3, billedMinutes: 5, cost: 0.024 });
    // (4 billed - 147s run) * $0.006, plus the public job's free minute.
    expect(linux?.roundingCost).toBeCloseTo((4 - 147 / 60) * 0.006, 3);
    expect(report.byRepository[0]).toMatchObject({
      repository: "acme/private",
      shortJobs: 4,
      shortCost: 0.074,
    });
    // 12, 20 and 20s; 30 and 45s; 90s.
    expect(report.lengths.map((bucket) => bucket.jobs)).toEqual([0, 3, 2, 1, 0, 0, 0, 0]);
    expect(report.lengths.at(-1)?.under).toBeNull();
  });

  test("lists each provider's runners on their own, at their own prices, picks left out", async () => {
    const { cookie, installationId } = await connectedWorkspace();

    const blacksmith = {
      labels: ["blacksmith-2vcpu-ubuntu-2404"],
      runnerName: "blacksmith-1",
      runnerGroupName: "blacksmith scale sets - blacksmith-2vcpu-ubuntu-2404",
    };

    await processWebhook(env, finished(installationId, 90, blacksmith));
    await processWebhook(env, finished(installationId, 20, blacksmith));
    await processWebhook(
      env,
      finished(installationId, 20, { labels: ["self-hosted"], runnerGroupName: "Default" }),
    );
    // The pick that routed a run: not a job of its own here, as on the rest of the page.
    await processWebhook(
      env,
      finished(installationId, 5, {
        labels: ["kinhin-relay"],
        runnerName: "pick",
        runnerGroupName: "Default",
      }),
    );

    const report = await usage(cookie);
    expect(report.totals.jobs).toBe(3);
    expect(report.byRunner.map((row) => row.key).sort()).toEqual([
      "blacksmith:blacksmith-2vcpu-ubuntu-2404",
      "self-hosted:default",
    ]);
    const row = report.byRunner.find((each) => each.key.startsWith("blacksmith:"))!;
    expect(row).toMatchObject({ jobs: 2, billedMinutes: 3, size: { vcpus: 2 } });
    expect(row.perMinute).toBeGreaterThan(0);
    expect(row.cost).toBeCloseTo(3 * row.perMinute, 3);
  });

  test("counts a job on the retry when its rollups fail to write", async () => {
    const { installationId } = await connectedWorkspace();
    const done = finished(installationId, 30);
    await env.DB.exec("alter table job_count rename to job_count_off");

    try {
      await expect(processWebhook(env, done)).rejects.toThrow();
    } finally {
      await env.DB.exec("alter table job_count_off rename to job_count");
    }

    // The queue redelivers the same message.
    await processWebhook(env, done);

    const counted = await env.DB.prepare(
      "select sum(success) as n from job_count where installation_id = ?",
    )
      .bind(installationId)
      .first<{ n: number }>();

    expect(counted?.n).toBe(1);
  });

  test("follows a job through its webhooks, counting it once it finishes", async () => {
    const { cookie, installationId } = await connectedWorkspace();

    const done = finished(installationId, 10, {
      steps: [
        step("Set up job", "10:00:00", "10:00:02"),
        step("Run pnpm test", "10:00:02", "10:00:10"),
        { ...step("Deploy", null, null), conclusion: "skipped" },
      ],
    });

    if (done.event !== "workflow_job") throw new Error("expected a job");

    const timingOf = async () => {
      const [row] = await createDb(env.DB)
        .select()
        .from(schema.jobTiming)
        .where(eq(schema.jobTiming.id, done.job.id));

      return row;
    };

    const queued = {
      ...done,
      deliveryId: "queued",
      action: "queued",
      job: {
        ...done.job,
        status: "queued",
        conclusion: null,
        runnerName: null,
        runnerGroupName: null,
        startedAt: null,
        completedAt: null,
      },
    } satisfies WebhookMessage;

    const running = {
      ...done,
      deliveryId: "running",
      action: "in_progress",
      job: { ...done.job, status: "in_progress", conclusion: null, completedAt: null },
    } satisfies WebhookMessage;

    // Queued, then running: stored, but no report counts it yet.
    await processWebhook(env, queued);
    expect(await timingOf()).toMatchObject({
      startedAt: null,
      runnerName: null,
      completedAt: null,
    });
    await processWebhook(env, running);
    expect(await timingOf()).toMatchObject({
      runnerName: "GitHub Actions 1",
      runnerGroupName: "GitHub Actions",
      completedAt: null,
    });
    expect((await usage(cookie)).totals.jobs).toBe(0);

    await processWebhook(env, done);
    await processWebhook(env, { ...done, deliveryId: "redelivered" });
    // A late delivery never rewinds a finished job.
    await processWebhook(env, { ...running, deliveryId: "late" });
    expect((await timingOf())?.completedAt?.toISOString()).toBe(done.job.completedAt);
    expect((await timingOf())?.steps).toEqual([
      ["Set up job", 2],
      ["Run pnpm test", 8],
    ]);
    expect((await usage(cookie)).totals).toMatchObject({ jobs: 1, shortJobs: 1 });
  });

  test("stores a cancelled job that ran out of time as timed out", async () => {
    const { installationId } = await connectedWorkspace();
    const annotations = new Map<number, string[]>();
    const requested: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requested.push(new URL(url).pathname);
        const id = Number(/check-runs\/(\d+)\/annotations/.exec(url)?.[1]);

        return Response.json((annotations.get(id) ?? []).map((message) => ({ message })));
      }),
    );

    const conclusionOf = async (message: WebhookMessage) => {
      if (message.event !== "workflow_job") throw new Error("expected a job");
      await processWebhook(env, message);

      const [row] = await createDb(env.DB)
        .select()
        .from(schema.jobTiming)
        .where(eq(schema.jobTiming.id, message.job.id));

      return row?.conclusion;
    };

    const timedOut = finished(installationId, 900, { conclusion: "cancelled" });

    if (timedOut.event !== "workflow_job") throw new Error("expected a job");
    annotations.set(timedOut.job.id, [
      "The job has exceeded the maximum execution time of 15m0s",
      "The operation was canceled.",
    ]);
    expect(await conclusionOf(timedOut)).toBe("timed_out");
    // Cancelled by hand or by a newer run: no such annotation.
    expect(await conclusionOf(finished(installationId, 60, { conclusion: "cancelled" }))).toBe(
      "cancelled",
    );
    // Cancelled before a runner took it, or not cancelled at all: GitHub isn't asked.
    const asked = requested.length;
    await conclusionOf(finished(installationId, 0, { conclusion: "cancelled", runnerName: null }));
    await conclusionOf(finished(installationId, 60, { conclusion: "failure" }));
    expect(requested).toHaveLength(asked);
  });

  test("purges timings past retention", async () => {
    const { cookie, installationId } = await connectedWorkspace();
    await processWebhook(env, finished(installationId, 10));
    const old = finished(installationId, 10);

    if (old.event !== "workflow_job") throw new Error("expected a job");
    const at = Date.now() - (JOB_TIMING_RETENTION_DAYS + 1) * 86_400_000;
    old.job.startedAt = new Date(at - 10_000).toISOString();
    old.job.completedAt = new Date(at).toISOString();
    await processWebhook(env, old);
    expect(await purgeOldJobTimings(createDb(env.DB))).toBeGreaterThanOrEqual(1);

    const rows = await createDb(env.DB)
      .select({ id: schema.jobTiming.id })
      .from(schema.jobTiming)
      .where(eq(schema.jobTiming.installationId, installationId));

    expect(rows).toHaveLength(1);
    expect((await usage(cookie)).totals.jobs).toBe(1);
  });

  test("rolls jobs past raw retention up into daily totals the 90-day report still counts", async () => {
    const { cookie, installationId } = await connectedWorkspace();
    const db = createDb(env.DB);
    // Noon UTC, 70 days ago (past RAW_RETENTION_DAYS), so every job lands on the same day.
    const day = Math.floor((Date.now() - 70 * 86_400_000) / 86_400_000) * 86_400_000;

    const at = (message: WebhookMessage, minutes: number) => {
      if (message.event !== "workflow_job") throw new Error("expected a job");
      const completed = day + 12 * 3_600_000 + minutes * 60_000;

      const seconds =
        (Date.parse(message.job.completedAt!) - Date.parse(message.job.startedAt!)) / 1000;

      message.job.startedAt = new Date(completed - seconds * 1000).toISOString();
      message.job.completedAt = new Date(completed).toISOString();

      return message;
    };

    await processWebhook(env, finished(installationId, 10));
    await processWebhook(env, at(finished(installationId, 12), 0));
    await processWebhook(env, at(finished(installationId, 90), 1));
    await processWebhook(env, at(finished(installationId, 20, { labels: ["macos-latest"] }), 2));
    await processWebhook(env, at(finished(installationId, 0, { conclusion: "skipped" }), 3));

    // Job lengths come from jobs' own rows only, so they're left out of the comparison.
    const withoutLengths = async (days: number) => {
      const { lengths: _, ...report } = await usage(cookie, days);

      return report;
    };

    const before = await withoutLengths(90);

    await purgeOldJobTimings(db);

    const raw = await db
      .select({ id: schema.jobTiming.id })
      .from(schema.jobTiming)
      .where(eq(schema.jobTiming.installationId, installationId));

    expect(raw).toHaveLength(1);

    const rolled = await db
      .select()
      .from(schema.jobTimingDaily)
      .where(eq(schema.jobTimingDaily.installationId, installationId));

    expect(rolled).toHaveLength(2);
    expect(rolled.find((row) => row.labels[0] === "ubuntu-latest")).toMatchObject({
      day: new Date(day),
      runnerGroupName: "GitHub Actions",
      jobs: 2,
      shortJobs: 1,
      runMs: 102_000,
      billedMinutes: 3,
      shortBilledMinutes: 1,
    });
    // The report reads the same either way; the last 30 days only see the recent job.
    expect(await withoutLengths(90)).toEqual(before);
    expect((await usage(cookie, 90)).totals).toMatchObject({ jobs: 4, shortJobs: 3 });
    expect((await usage(cookie)).totals.jobs).toBe(1);

    // A job on that day that finished late adds to its rows rather than replacing them.
    await processWebhook(env, at(finished(installationId, 30), 4));
    await purgeOldJobTimings(db);
    expect((await usage(cookie, 90)).totals).toMatchObject({ jobs: 5, shortJobs: 4 });
  });

  test("keeps jobs within raw retention as their own rows", async () => {
    const { installationId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const recent = finished(installationId, 10);

    if (recent.event !== "workflow_job") throw new Error("expected a job");
    const at = Date.now() - (RAW_RETENTION_DAYS - 1) * 86_400_000;
    recent.job.startedAt = new Date(at - 10_000).toISOString();
    recent.job.completedAt = new Date(at).toISOString();
    await processWebhook(env, recent);
    await purgeOldJobTimings(db);

    const raw = await db
      .select({ id: schema.jobTiming.id })
      .from(schema.jobTiming)
      .where(eq(schema.jobTiming.installationId, installationId));

    expect(raw).toHaveLength(1);
  });

  test("purges runner waits and spend months past the report's range", async () => {
    const { installationId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const old = new Date(Date.now() - 100 * 86_400_000);
    const recent = new Date(Date.now() - 86_400_000);
    const runner = { provider: "github", platform: "linux", vcpus: 2, installationId, jobs: 1 };
    await db.insert(schema.runnerWaitDay).values([
      { ...runner, day: old },
      { ...runner, day: recent },
    ]);
    const spend = { installationId, provider: "depot", usdMicros: 1, jobs: 1 };
    await db.insert(schema.providerSpendMonth).values([
      { ...spend, month: old },
      { ...spend, month: recent },
    ]);
    await purgeOldJobTimings(db);

    const waits = await db
      .select({ day: schema.runnerWaitDay.day })
      .from(schema.runnerWaitDay)
      .where(eq(schema.runnerWaitDay.installationId, installationId));

    expect(waits).toEqual([{ day: recent }]);

    const months = await db
      .select({ month: schema.providerSpendMonth.month })
      .from(schema.providerSpendMonth)
      .where(eq(schema.providerSpendMonth.installationId, installationId));

    expect(months).toEqual([{ month: recent }]);
  });

  test("purges jobs that never finished after a week", async () => {
    const { installationId } = await connectedWorkspace();
    const db = createDb(env.DB);
    const stuck = finished(installationId, 10);
    const fresh = finished(installationId, 10);

    for (const message of [stuck, fresh]) {
      if (message.event !== "workflow_job") throw new Error("expected a job");
      await processWebhook(env, {
        ...message,
        action: "in_progress",
        job: { ...message.job, status: "in_progress", conclusion: null, completedAt: null },
      });
    }

    if (stuck.event !== "workflow_job") throw new Error("expected a job");
    await db
      .update(schema.jobTiming)
      .set({ createdAt: new Date(Date.now() - 8 * 86_400_000) })
      .where(eq(schema.jobTiming.id, stuck.job.id));
    expect(await purgeOldJobTimings(db)).toBeGreaterThanOrEqual(1);

    const rows = await db
      .select({ id: schema.jobTiming.id })
      .from(schema.jobTiming)
      .where(eq(schema.jobTiming.installationId, installationId));

    expect(rows).toHaveLength(1);
  });

  test("stores no timing for a skipped job that reaches the queue", async () => {
    const { installationId } = await connectedWorkspace();
    const skipped = finished(installationId, 0, { conclusion: "skipped", labels: [] });

    if (skipped.event !== "workflow_job") throw new Error("expected a job");
    // Seen while queued first, so its open row has to go too.
    await processWebhook(env, {
      ...skipped,
      action: "queued",
      job: { ...skipped.job, status: "queued", conclusion: null, completedAt: null },
    });
    await processWebhook(env, skipped);

    const timings = await createDb(env.DB)
      .select({ id: schema.jobTiming.id })
      .from(schema.jobTiming)
      .where(eq(schema.jobTiming.id, skipped.job.id));

    expect(timings).toHaveLength(0);
  });

  test("another workspace's jobs stay out", async () => {
    const { installationId } = await connectedWorkspace();
    await processWebhook(env, finished(installationId, 10));
    const { cookie } = await connectedWorkspace();
    expect((await usage(cookie)).totals.jobs).toBe(0);
  });
});

describe("routed job minutes", () => {
  test("a routed job's step and minutes go on its finished line, once", async () => {
    const { installationId, workspaceId } = await connectedWorkspace();
    const label = "blacksmith-2vcpu-ubuntu-2404";
    const routed = finished(installationId, 90, { labels: [label], runnerName: "blacksmith-1" });

    if (routed.event !== "workflow_job") throw new Error("not a job");
    await env.DB.prepare(
      `insert into route_decision (workspace_id, repository_id, run_id, run_attempt, step, runner, skipped, not_in_order, machine, github, hosted, created_at) values (?1, ?2, ?3, 1, 'blacksmith', ?4, '[]', '[]', '[]', '[]', '{}', ?5)`,
    )
      .bind(workspaceId, routed.repository.id, routed.job.runId, label, Date.now())
      .run();
    expect(await processWebhook(env, routed)).toMatchObject({
      routedStep: "blacksmith",
      billedMinutes: 2,
      runMs: 90_000,
    });
    // GitHub delivering it again doesn't count the job twice.
    expect(await processWebhook(env, routed)).not.toHaveProperty("billedMinutes");

    // A job no pick routed, a skipped one, and a pick itself.
    for (const job of [
      finished(installationId, 30),
      finished(installationId, 0, { conclusion: "skipped" }),
      finished(installationId, 12, { labels: ["kinhin-relay"] }),
    ])
      expect(await processWebhook(env, job)).not.toHaveProperty("routedStep");
  });
});

describe("archive", () => {
  // Noon UTC, 75 days ago: past raw retention, so the hourly cleanup rolls the day up.
  const day = Math.floor((Date.now() - 75 * 86_400_000) / 86_400_000) * 86_400_000;

  const aged = (message: WebhookMessage, minutes: number) => {
    if (message.event !== "workflow_job") throw new Error("expected a job");
    const completed = day + 12 * 3_600_000 + minutes * 60_000;
    message.job.startedAt = new Date(completed - 10_000).toISOString();
    message.job.completedAt = new Date(completed).toISOString();

    return message;
  };

  const kept = async (installationId: number) =>
    createDb(env.DB)
      .select({ id: schema.jobTiming.id })
      .from(schema.jobTiming)
      .where(eq(schema.jobTiming.installationId, installationId));

  test("sends every job of a day before rolling it up, and keeps the day when a send fails", async () => {
    const { installationId } = await connectedWorkspace();
    await processWebhook(env, aged(finished(installationId, 10), 0));
    await processWebhook(env, aged(finished(installationId, 4, { conclusion: "failure" }), 1));
    const db = createDb(env.DB);

    const down = { send: vi.fn(async () => Promise.reject(new Error("down"))) };
    await purgeOldJobTimings(db, Date.now(), { jobs: down });
    expect(down.send).toHaveBeenCalled();
    expect(await kept(installationId)).toHaveLength(2);

    const jobs = { send: vi.fn<(rows: ArchivedJob[]) => Promise<void>>(async () => {}) };
    await purgeOldJobTimings(db, Date.now(), { jobs });
    expect(await kept(installationId)).toHaveLength(0);
    const sent = jobs.send.mock.calls.flatMap(([rows]) => rows);
    const ours = sent.filter((row) => row.installation_id === installationId);
    expect(ours.map((row) => row.conclusion).sort()).toEqual(["failure", "success"]);
    expect(Object.keys(ours[0]!)).toEqual(testing.archiveFields("ci_jobs"));
  });
});
