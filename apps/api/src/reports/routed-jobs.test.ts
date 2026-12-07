import type { RoutedTotals } from "@kinhin-relay/api-types";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { findInstallationAndWorkspace } from "../github/installations.ts";
import { recordJobTiming, rollUpJobTimings } from "../ingest/job-timings.ts";
import { DAY_MS, RAW_RETENTION_DAYS, utcDay } from "../time.ts";
import * as testing from "../testing.ts";
import { lastDays, withPrior } from "./report-window.ts";
import { routedTotals } from "./routed-jobs.ts";

const REPO = 901;

let env: Env;
let ids = 990_000;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

async function workspace() {
  const { cookie } = await testing.signIn(env);
  const slug = `routed-${crypto.randomUUID().slice(0, 8)}`;

  return testing.createWorkspace(env, cookie, slug, slug);
}

type Decision = typeof schema.routeDecision.$inferInsert;

function pick(workspaceId: string, runId: number, row: Partial<Decision> = {}): Decision {
  return {
    workspaceId,
    repositoryId: REPO,
    runId,
    runAttempt: 1,
    pickJobId: `pick-${runId}-${row.runAttempt ?? 1}-${row.runner ?? ""}`,
    step: "machine",
    runner: "rr-abc",
    skipped: [],
    notInOrder: [],
    machine: [],
    github: [],
    ...row,
  };
}

interface Job {
  runId: number;
  runAttempt?: number;
  labels: string[];
  minutes?: number;
  completedAt?: number;
  runnerName?: string | null;
}

/** Delivers a job's `completed` webhook, as the queue does. */
async function finish(db: Db, installationId: number, job: Job) {
  ids += 1;
  const completedAt = job.completedAt ?? Date.now() - 3_600_000;
  const startedAt = completedAt - (job.minutes ?? 2) * 60_000 + 1_000;
  await recordJobTiming(
    db,
    {
      event: "workflow_job",
      deliveryId: `routed-${ids}`,
      action: "completed",
      installationId,
      receivedAt: new Date().toISOString(),
      repository: { id: REPO, fullName: "acme/app" },
      job: {
        id: ids,
        runId: job.runId,
        runAttempt: job.runAttempt ?? 1,
        name: "test",
        workflowName: "CI",
        status: "completed",
        conclusion: "success",
        labels: job.labels,
        headBranch: "main",
        headSha: "abc",
        runnerName: job.runnerName === undefined ? "runner" : job.runnerName,
        runnerGroupName: "Default",
        createdAt: new Date(startedAt - 5_000).toISOString(),
        startedAt: new Date(startedAt).toISOString(),
        completedAt: new Date(completedAt).toISOString(),
      },
    },
    await findInstallationAndWorkspace(db, installationId),
  );
}

describe("routed jobs", () => {
  test("counts the jobs a pick routed, re-runs included", async () => {
    const { workspace: ws, cookie } = await workspace();
    const db = createDb(env.DB);
    await db.insert(schema.routeDecision).values([
      pick(ws.id, 1),
      pick(ws.id, 2, { step: "github", runner: "ubuntu-latest" }),
      // Attempt 2 of run 3 picked again and went elsewhere.
      pick(ws.id, 3),
      pick(ws.id, 3, { runAttempt: 2, step: "blacksmith", runner: "blacksmith-2vcpu" }),
      // Nothing fit.
      pick(ws.id, 4, { step: null, runner: null }),
    ]);

    const jobs: Job[] = [
      // The pick itself: not counted.
      { runId: 1, labels: ["kinhin-relay"] },
      { runId: 1, labels: ["RR-abc"], minutes: 3 },
      // Named its own runner in a routed run.
      { runId: 1, labels: ["self-hosted"] },
      { runId: 2, labels: ["ubuntu-latest"] },
      // "Re-run failed jobs": attempt 2 has no pick of its own, so attempt 1's routed it.
      { runId: 1, runAttempt: 2, labels: ["rr-abc"] },
      // Attempt 2 has its own pick, so attempt 1's no longer counts.
      { runId: 3, runAttempt: 2, labels: ["rr-abc"] },
      { runId: 3, runAttempt: 2, labels: ["blacksmith-2vcpu"] },
      { runId: 4, labels: ["ubuntu-latest"] },
      // No runner ever took it.
      { runId: 1, labels: ["rr-abc"], runnerName: null },
    ];

    for (const job of jobs) await finish(db, ws.installationId, job);

    const res = await testing.call(env, "/usage?days=7", cookie);
    expect(res.status).toBe(200);
    const { routed } = (await res.json()) as { routed: RoutedTotals };
    expect(routed).toMatchObject({ jobs: 4, minutes: 9, prior: { jobs: 0, minutes: 0 } });
    expect(routed.kept).toMatchObject({ jobs: 4, minutes: 9 });

    // Once the day leaves job_timing, routed_job_day holds it and the totals stay the same.
    await rollUpJobTimings(db, Date.now() + (RAW_RETENTION_DAYS + 2) * DAY_MS);

    const days = await db.query.routedJobDay.findMany({
      where: (t, { eq }) => eq(t.installationId, ws.installationId),
    });

    expect(days).toEqual([
      {
        installationId: ws.installationId,
        day: new Date(utcDay(Date.now() - 3_600_000)),
        jobs: 4,
        billedMinutes: 9,
      },
    ]);
    const after = await routedTotals(db, ws.id, withPrior(lastDays(7)));
    expect(after).toMatchObject({ jobs: 4, minutes: 9, kept: { jobs: 4, minutes: 9 } });
  });

  test("reads days past the raw retention from routed_job_day", async () => {
    const { workspace: ws } = await workspace();
    const db = createDb(env.DB);
    const now = Date.now();
    const old = utcDay(now - 80 * DAY_MS);
    await db.insert(schema.routedJobDay).values([
      { installationId: ws.installationId, day: new Date(old), jobs: 40, billedMinutes: 120 },
      // Before the window: in what's kept, not the window.
      {
        installationId: ws.installationId,
        day: new Date(old - 30 * DAY_MS),
        jobs: 5,
        billedMinutes: 5,
      },
    ]);
    await db.insert(schema.routeDecision).values(pick(ws.id, 50));
    await finish(db, ws.installationId, { runId: 50, labels: ["rr-abc"] });

    const window = withPrior({ from: now - 90 * DAY_MS, to: now });
    const totals = await routedTotals(db, ws.id, window, {}, now);
    expect(totals).toMatchObject({ jobs: 41, minutes: 122 });
    // The 90 days before reach past the first kept day.
    expect(totals.prior).toBeNull();
    expect(totals.kept).toEqual({
      since: old - 30 * DAY_MS,
      jobs: 46,
      minutes: 127,
    });
    // Filters read single jobs only.
    const filtered = await routedTotals(db, ws.id, window, { workflow: "CI" }, now);
    expect(filtered).toMatchObject({ jobs: 1, minutes: 2, kept: null });
  });
});
