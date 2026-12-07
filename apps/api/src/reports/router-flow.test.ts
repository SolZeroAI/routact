import type { RouterFlow } from "@kinhin-relay/api-types";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { flowRoute } from "./router-flow.ts";
import * as testing from "../testing.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

let jobIds = 970_000;

type Timing = typeof schema.jobTiming.$inferInsert;

type Decision = typeof schema.routeDecision.$inferInsert;

// A two-minute job in run `runId`, ending an hour ago.
function timing(installationId: number, runId: number, job: Partial<Timing> = {}): Timing {
  jobIds += 1;
  const completed = Date.now() - 3_600_000;

  return {
    id: jobIds,
    installationId,
    repositoryId: 801,
    repositoryFullName: "acme/app",
    runId,
    runAttempt: 1,
    workflowName: "CI",
    name: "test",
    labels: ["ubuntu-latest"],
    conclusion: "success",
    runnerName: "runner",
    startedAt: new Date(completed - 120_000),
    completedAt: new Date(completed),
    ...job,
  };
}

function pick(workspaceId: string, runId: number, row: Partial<Decision> = {}): Decision {
  return {
    workspaceId,
    repositoryId: 801,
    runId,
    runAttempt: 1,
    pickJobId: `pick-${runId}-${row.runner ?? ""}`,
    step: "machine",
    runner: "rr-abc",
    skipped: [],
    notInOrder: [],
    machine: [],
    github: [],
    createdAt: new Date(Date.now() - 4_000_000),
    ...row,
  };
}

describe("router flow", () => {
  test("names how a pick placed its job", () => {
    expect(flowRoute(null, false)).toBe("direct");
    expect(flowRoute("[]", true)).toBe("waited");
    expect(flowRoute('[{"key":"machine","reason":"not_configured"}]', false)).toBe("first");
    expect(flowRoute('[{"key":"github","reason":"minutes_limit"}]', false)).toBe("limit");
  });

  test("follows each job from its repo through its pick to its provider and size", async () => {
    const { cookie: signedIn } = await testing.signIn(env);
    const { workspace, cookie } = await testing.createWorkspace(env, signedIn, "Flow", "flow");
    const installationId = 8300;
    const db = createDb(env.DB);
    await db.insert(schema.githubInstallation).values({
      id: installationId,
      accountId: installationId,
      accountLogin: "flow-org",
      accountType: "Organization",
    });
    await testing.useInstallation(env, workspace.id, installationId);
    await db.insert(schema.githubRepository).values([
      { id: 801, installationId, fullName: "acme/app", private: true, githubStateAt: new Date() },
      { id: 802, installationId, fullName: "acme/oss", private: false, githubStateAt: new Date() },
    ]);
    const id = workspace.id;
    await db.insert(schema.routeDecision).values([
      pick(id, 1),
      pick(id, 2, {
        step: "blacksmith",
        runner: "blacksmith-4vcpu-ubuntu-2404",
        skipped: [{ key: "machine", reason: "machine_full" }],
      }),
      pick(id, 3, { waitedAt: new Date() }),
      pick(id, 4, {
        step: "github",
        runner: "ubuntu-latest",
        skipped: [{ key: "blacksmith", reason: "minutes_limit" }],
      }),
    ]);

    // One at a time: D1 binds at most 100 values a statement.
    const jobs = [
      // The pick itself: left out.
      timing(installationId, 1, { labels: ["kinhin-relay"] }),
      timing(installationId, 1, { labels: ["rr-abc"], machineId: "m1" }),
      timing(installationId, 1, { labels: ["rr-abc"], machineId: "m1" }),
      // In a routed run, but named its runner itself.
      timing(installationId, 1, { labels: ["ubuntu-latest"] }),
      timing(installationId, 2, { labels: ["blacksmith-4vcpu-ubuntu-2404"] }),
      timing(installationId, 3, { labels: ["RR-ABC"], machineId: "m1" }),
      timing(installationId, 4, { labels: ["ubuntu-latest"] }),
      // A runner on a machine whose jobs run on it, with all its cores.
      timing(installationId, 6, { labels: ["rr-def"], machineId: "m2" }),
      // No pick, in a public repo: free on GitHub.
      timing(installationId, 5, { repositoryId: 802, repositoryFullName: "acme/oss" }),
    ];

    for (const row of jobs) await db.insert(schema.jobTiming).values(row);
    await db.insert(schema.machine).values({
      id: "m2",
      workspaceId: workspace.id,
      source: "github",
      name: "mac-mini",
      cpuCores: 8,
    });

    const res = await testing.call(env, "/usage/flow?days=7", cookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as RouterFlow;

    const links = Object.fromEntries(
      body.links.map(({ repository, route, provider, ...sums }) => [
        `${repository} ${route} ${provider}`,
        sums,
      ]),
    );

    expect(Object.keys(links).sort()).toEqual([
      "acme/app direct github",
      "acme/app direct machine",
      "acme/app first machine",
      "acme/app limit github",
      "acme/app machines blacksmith",
      "acme/app waited machine",
      "acme/oss direct github",
    ]);
    // Sizes from the labels; a machine without a row (or a VM size) has none.
    expect(links["acme/app first machine"]).toEqual({ vcpus: null, jobs: 2, minutes: 4, cost: 0 });
    expect(links["acme/app machines blacksmith"]!.vcpus).toBe(4);
    expect(links["acme/app direct machine"]!.vcpus).toBe(8);
    expect(links["acme/app limit github"]!.vcpus).toBe(2);
    expect(links["acme/oss direct github"]).toMatchObject({ jobs: 1, minutes: 2, cost: 0 });
    expect(links["acme/app limit github"]!.cost).toBeGreaterThan(0);
    expect(links["acme/app machines blacksmith"]!.cost).toBeGreaterThan(0);
    expect(body.links[0]).toMatchObject({ route: "first", jobs: 2 });
  });
});
