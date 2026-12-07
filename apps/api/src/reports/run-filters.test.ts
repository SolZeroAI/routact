import {
  agentColumn,
  branchAgent,
  explicitAgents,
  mergeAgents,
  parseRunFilters,
  runAgent,
} from "@kinhin-relay/api-types";
import type { WebhookMessage } from "@kinhin-relay/github-webhooks";
import { beforeAll, describe, expect, test } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { usageReport } from "../ingest/job-timings.ts";
import * as testing from "../testing.ts";
import { recentJobs } from "./job-times.ts";
import { lastDays, withPrior } from "./report-window.ts";
import { breakdown } from "./breakdown.ts";
import { jobOs } from "./runner-rates.ts";
import { runFilterOptions } from "./run-filters.ts";
import { listRuns, performanceReport, recordWorkflowRun } from "./runs.ts";

let env: Env;

beforeAll(async () => {
  env = await testing.createTestEnv();
});

describe("agents", () => {
  test("names an agent from the account that started the run", () => {
    expect(explicitAgents(["zach", "Copilot"], null)).toEqual(["copilot"]);
    expect(explicitAgents(["devin-ai-integration[bot]"], null)).toEqual(["devin"]);
    expect(explicitAgents(["zach"], null)).toEqual([]);
  });

  test("names agents from commit trailers", () => {
    expect(
      explicitAgents(["zach"], "fix: x\n\nCo-Authored-By: Claude <noreply@anthropic.com>"),
    ).toEqual(["claude"]);
    expect(
      explicitAgents(["zach"], "feat: y\n\nCo-authored-by: Cursor Agent <a@cursor.com>"),
    ).toEqual(["cursor"]);
    // Mentioning one in the subject isn't a trailer.
    expect(explicitAgents(["zach"], "docs: how to use Claude")).toEqual([]);
  });

  test("names every co-author, the account that started the run first", () => {
    const message = "feat: z\n\nCo-authored-by: Claude <a@b.c>\nCo-authored-by: Codex <d@e.f>";
    expect(explicitAgents(["Copilot"], message)).toEqual(["copilot", "claude", "codex"]);
    expect(agentColumn(explicitAgents(["zach"], message))).toBe("claude,codex");
    expect(agentColumn([])).toBeNull();
  });

  test("guesses from a branch name, but stored agents win", () => {
    expect(branchAgent("codex/fix-login")).toBe("codex");
    expect(branchAgent("main")).toBeNull();
    expect(runAgent(null, "claude/add-filters")).toEqual({ id: "claude", likely: true });
    expect(runAgent("copilot", "claude/add-filters")).toEqual({ id: "copilot", likely: false });
    expect(runAgent("claude,codex,nobody", null)).toEqual({
      id: "claude",
      likely: false,
      others: ["codex"],
    });
  });

  test("merges several runs' agents, a branch's guess only when none names one", () => {
    const claude = { id: "claude", likely: false } as const;
    const codex = { id: "codex", likely: true } as const;
    expect(mergeAgents([null, codex, claude, { ...claude, others: ["copilot"] }])).toEqual({
      id: "claude",
      likely: false,
      others: ["copilot"],
    });
    expect(mergeAgents([null, codex])).toEqual(codex);
    expect(mergeAgents([null])).toBeNull();
  });

  test("reads only known filters", () => {
    expect(
      parseRunFilters({ person: " ada ", agent: "nobody", trigger: "", branch: "x".repeat(300) }),
    ).toEqual({ person: "ada" });
    expect(parseRunFilters({ agent: "any", workflow: "CI" })).toEqual({
      agent: "any",
      workflow: "CI",
    });
  });
});

const HOUR = 3_600_000;
let ids = 900_000;

type RunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

type Run = Partial<RunMessage["run"]>;

async function workspaceWithRuns() {
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Filters", `filters-${ids}`);
  const installationId = 9100 + (ids % 1000);
  const db = createDb(env.DB);
  await db.insert(schema.githubInstallation).values({
    id: installationId,
    accountId: installationId,
    accountLogin: `filters-org-${ids}`,
    accountType: "Organization",
  });
  await testing.useInstallation(env, workspace.id, installationId);

  // One finished run with one 90-second job, started by `login`.
  const addRun = async (login: string, run: Run = {}) => {
    ids += 1;
    const completed = Date.now() - HOUR;

    const message: RunMessage = {
      event: "workflow_run",
      deliveryId: `d-${ids}`,
      action: "completed",
      installationId,
      receivedAt: new Date().toISOString(),
      repository: { id: installationId * 10, fullName: "acme/app" },
      run: {
        id: ids,
        runAttempt: 1,
        workflowName: "CI",
        workflowId: null,
        workflowPath: null,
        defaultBranch: "main",
        displayTitle: "a change",
        event: "pull_request",
        actorLogin: login,
        startedBy: { id: null, login },
        triggeredBy: { id: null, login },
        headBranch: "feature",
        headSha: `sha-${ids}`,
        pullRequestNumber: null,
        headCommitMessage: null,
        status: "completed",
        conclusion: "success",
        htmlUrl: null,
        runStartedAt: new Date(completed - 100_000).toISOString(),
        updatedAt: new Date(completed).toISOString(),
        ...run,
      },
    };

    await recordWorkflowRun(db, message);
    await db.insert(schema.jobTiming).values({
      id: ids,
      installationId,
      repositoryId: installationId * 10,
      repositoryFullName: "acme/app",
      runId: ids,
      runAttempt: 1,
      workflowName: message.run.workflowName,
      name: "test",
      labels: ["ubuntu-latest"],
      conclusion: "success",
      runnerName: "runner",
      runnerGroupName: "GitHub Actions",
      queuedAt: new Date(completed - 95_000),
      startedAt: new Date(completed - 90_000),
      completedAt: new Date(completed),
    });
  };

  await addRun("ada", {
    headCommitMessage:
      "fix: x\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nCo-authored-by: Codex <c@d.e>",
  });
  await addRun("ada", { headBranch: "codex/tidy" });
  await addRun("grace", { event: "push", headBranch: "main" });
  await addRun("dependabot[bot]", { headBranch: "dependabot/npm/vite", workflowName: "Deps" });

  return { db, workspaceId: workspace.id };
}

describe("run filters", () => {
  test("stores the agents a run's commit names", async () => {
    const { db, workspaceId } = await workspaceWithRuns();
    const report = await listRuns(db, workspaceId, lastDays(1));
    expect(report.runs.map((run) => run.agent)).toEqual(
      expect.arrayContaining([
        { id: "claude", likely: false, others: ["codex"] },
        { id: "codex", likely: true },
        null,
      ]),
    );
  });

  test("narrows History, Performance and Usage the same way", async () => {
    const { db, workspaceId } = await workspaceWithRuns();
    const window = lastDays(1);

    const count = async (query: Record<string, string>) => {
      const filters = parseRunFilters(query);

      const [runs, jobs, performance, usage] = await Promise.all([
        listRuns(db, workspaceId, window, undefined, filters),
        recentJobs(db, workspaceId, window, filters),
        performanceReport(db, workspaceId, withPrior(window), filters),
        usageReport(db, workspaceId, window, filters),
      ]);

      const wallRuns = performance.workflows.reduce((sum, row) => sum + (row.wall?.runs ?? 0), 0);
      expect(jobs.jobs).toHaveLength(runs.runs.length);
      expect(wallRuns).toBe(runs.runs.length);
      expect(usage.totals.jobs).toBe(runs.runs.length);

      return runs.runs.length;
    };

    expect(await count({})).toBe(4);
    expect(await count({ person: "ada" })).toBe(2);
    expect(await count({ person: "bots" })).toBe(1);
    expect(await count({ trigger: "push" })).toBe(1);
    expect(await count({ branch: "main" })).toBe(1);
    expect(await count({ workflow: "Deps" })).toBe(1);
    expect(await count({ agent: "any" })).toBe(2);
    expect(await count({ agent: "none" })).toBe(2);
    expect(await count({ agent: "claude" })).toBe(1);
    // A co-author counts as much as the agent that started it.
    expect(await count({ agent: "codex", person: "ada" })).toBe(2);
  });

  test("lists what each filter can be set to, busiest first", async () => {
    const { db, workspaceId } = await workspaceWithRuns();
    const options = await runFilterOptions(db, workspaceId, lastDays(1));
    expect(options.person).toEqual([
      { value: "ada", runs: 2 },
      { value: "dependabot[bot]", runs: 1 },
      { value: "grace", runs: 1 },
    ]);
    expect(options.workflow[0]).toEqual({ value: "CI", runs: 3 });
    expect(options.trigger).toEqual([
      { value: "pull_request", runs: 3 },
      { value: "push", runs: 1 },
    ]);
    expect(options.agent).toEqual([
      { value: "claude", runs: 1 },
      { value: "codex", runs: 1 },
    ]);
  });
});

describe("breakdown", () => {
  test("cuts jobs by person, agent, workflow and provider, with the run filters", async () => {
    const { db, workspaceId } = await workspaceWithRuns();
    const window = lastDays(1);

    const keys = async (by: Parameters<typeof breakdown>[3]["by"], query = {}) => {
      const report = await breakdown(db, workspaceId, window, {
        by,
        filters: parseRunFilters(query),
      });

      return Object.fromEntries(report.rows.map((row) => [row.key, row.runs ?? row.jobs]));
    };

    expect(await keys("person")).toEqual({ ada: 2, grace: 1, "dependabot[bot]": 1 });
    expect(await keys("agent")).toEqual({ claude: 1, codex: 1, none: 2 });
    expect(await keys("workflow")).toEqual({ CI: 3, Deps: 1 });
    expect(await keys("trigger", { person: "ada" })).toEqual({ pull_request: 2 });
    // Jobs, since one run's jobs can run on several providers.
    expect(await keys("provider")).toEqual({ github: 4 });
    expect(await keys("os")).toEqual({ linux: 4 });
  });

  test("narrows to one repo", async () => {
    const { db, workspaceId } = await workspaceWithRuns();

    const jobs = async (repo?: string) =>
      (await breakdown(db, workspaceId, lastDays(1), { by: "os", repo })).total.jobs;

    expect(await jobs("acme/app")).toBe(await jobs());
    expect(await jobs("acme/elsewhere")).toBe(0);
  });

  test("adds up minutes, cost and waits, a day at a time", async () => {
    const { db, workspaceId } = await workspaceWithRuns();

    const report = await breakdown(db, workspaceId, lastDays(2), {
      by: "workflow",
      perDay: true,
      limit: 1,
    });

    expect(report.days).toHaveLength(3);
    expect(report.total).toMatchObject({ runs: 4, jobs: 4, minutes: 6, billedMinutes: 8 });
    expect(report.total.waitSeconds).toBe(5);
    expect(report.total.cost).toBeGreaterThan(0);
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ key: "CI", repository: "acme/app", runs: 3 });
    expect(report.rows[0]!.perDay!.runs!.reduce((a, b) => a + b, 0)).toBe(3);
    expect(report.rest).toMatchObject({ rows: 1, runs: 1 });
  });
});

describe("jobOs", () => {
  test("reads the operating system from runs-on labels, Linux by default", () => {
    expect(jobOs(["macos-15"])).toBe("macos");
    expect(jobOs(["blacksmith-6vcpu-macos-15"])).toBe("macos");
    expect(jobOs(["self-hosted", "macOS", "ARM64"])).toBe("macos");
    expect(jobOs(["xcode-27"])).toBe("macos");
    expect(jobOs(["windows-latest"])).toBe("windows");
    expect(jobOs(["ubuntu-latest"])).toBe("linux");
    expect(jobOs(["self-hosted", "gpu"])).toBe("linux");
  });
});
