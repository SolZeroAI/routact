import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { jobTimesReport } from "../reports/job-times.ts";
import * as testing from "../testing.ts";
import { classifyJobTypes } from "./job-type.ts";
import { AI_DEFAULTS, saveAiSettings, setWorkspaceAi } from "./settings.ts";

let env: Env;
let workspaceId: string;
let installationId: number;
let run: ReturnType<typeof vi.fn>;
let ids = 0;

// Names the rules in job-type-rules.ts don't sort, so the model is asked.
const kinds: Record<string, string> = { checks: "lint", suite: "test", ship: "deploy" };

// Jobs the model isn't sure about.
const unsure = new Set(["misc"]);

async function job(
  name: string,
  workflow = "CI",
  labels = ["ubuntu-latest"],
  steps: [string, number][] | null = null,
  completed = Date.now() - 3_600_000,
) {
  ids += 1;
  await createDb(env.DB)
    .insert(schema.jobTiming)
    .values({
      id: ids,
      installationId,
      repositoryId: 77,
      repositoryFullName: "acme/app",
      runId: ids,
      runAttempt: 1,
      workflowName: workflow,
      name,
      labels,
      conclusion: "success",
      runnerName: "runner",
      runnerGroupName: "GitHub Actions",
      queuedAt: new Date(completed - 65_000),
      startedAt: new Date(completed - 60_000),
      completedAt: new Date(completed),
      steps,
    });
}

async function enableAi(on = true) {
  const op = await testing.signInOperator(env);
  await saveAiSettings(
    createDb(env.DB),
    { ...AI_DEFAULTS, enabled: on, features: ["job_type"] },
    op.user.id,
  );
}

beforeEach(async () => {
  run = vi.fn(async (_model: string, input: { state: { job: string } }) => {
    const choice = kinds[input.state.job.split(" ")[0]!] ?? "other";

    return {
      answers: {
        kind: {
          type: "choice",
          choice,
          confidence: unsure.has(input.state.job) ? 0.3 : 0.9,
          probabilities: { [choice]: 0.9 },
        },
        several: { type: "noul", noul: 0.1 },
      },
      usage: { input_tokens: 150, output_tokens: 10 },
    };
  });
  env = await testing.createTestEnv({ env: { AI: { run } as unknown as Ai } });
  const { cookie } = await testing.signIn(env);
  const { workspace } = await testing.createWorkspace(env, cookie, "Acme", "acme");
  workspaceId = workspace.id;
  installationId = workspace.installationId;
});

describe("classifyJobTypes", () => {
  test("does nothing while AI is off", async () => {
    await job("lint");
    expect(await classifyJobTypes(env, installationId)).toBe(0);
    expect(run).not.toHaveBeenCalled();
  });

  test("classifies each recent job once, matrix legs together, and adds types to job times", async () => {
    await enableAi();
    await job("checks");
    await job("suite (node 22)");
    await job("suite (node 24)");
    await job("ship", "Release");
    // A pick takes its workflow's name, so it would read as that work: it's left out.
    await job("relay / Kinhin Relay", "CI", ["kinhin-relay"]);
    // Its name says what it does: no question for the model.
    await job("lint");

    await job("misc");

    expect(await classifyJobTypes(env, installationId)).toBe(4);
    expect(run).toHaveBeenCalledTimes(4);
    // Already known: no more calls.
    expect(await classifyJobTypes(env, installationId)).toBe(0);
    expect(run).toHaveBeenCalledTimes(4);

    const report = await jobTimesReport(createDb(env.DB), workspaceId);
    const ci = report.workflows.find((w) => w.workflow === "CI")!;
    expect(ci.jobs.find((j) => j.name === "checks")?.type).toBe("lint");
    expect(ci.jobs.find((j) => j.name === "lint")?.type).toBe("lint");
    // Too unsure to show.
    expect(ci.jobs.find((j) => j.name === "misc")?.type).toBeUndefined();
    const suite = ci.jobs.find((j) => j.name === "suite")!;
    expect(suite.type).toBe("test");
    expect(suite.legs?.every((leg) => leg.type === "test")).toBe(true);
    expect(report.workflows.find((w) => w.workflow === "Release")?.jobs[0]?.type).toBe("deploy");

    // Turning AI off hides the model's answers; names still say theirs.
    await setWorkspaceAi(createDb(env.DB), workspaceId, false, null);
    const after = await jobTimesReport(createDb(env.DB), workspaceId);
    expect(after.workflows.flatMap((w) => w.jobs).flatMap((j) => j.type ?? [])).toEqual(["lint"]);
  });

  test("shows the model the job's own steps, from its latest run", async () => {
    await enableAi();
    await job("suite", "CI", [], [["Old step", 3]], Date.now() - 7_200_000);
    await job(
      "suite",
      "CI",
      [],
      [
        ["Set up job", 1],
        ["Run actions/checkout@v4", 2],
        ["Run pnpm install", 20],
        ["Run the suite", 90],
        ["Post Run actions/checkout@v4", 1],
      ],
    );
    await classifyJobTypes(env, installationId);
    expect(run.mock.calls[0]![1].state).toMatchObject({ job: "suite", steps: ["Run the suite"] });
  });

  test("asks once for workflows named per run", async () => {
    await enableAi();
    await job("ship", "Review #123 [ab12c]");
    await job("ship", "Review #124 [x9y8z]");
    expect(await classifyJobTypes(env, installationId)).toBe(1);
    const report = await jobTimesReport(createDb(env.DB), workspaceId);
    expect(report.workflows.flatMap((w) => w.jobs).map((j) => j.type)).toEqual([
      "deploy",
      "deploy",
    ]);
  });

  test("asks again about an unsure job a week later", async () => {
    await enableAi();
    await job("misc");
    expect(await classifyJobTypes(env, installationId)).toBe(1);
    expect(await classifyJobTypes(env, installationId, Date.now() + 86_400_000)).toBe(0);
    unsure.delete("misc");
    // The question changed (new steps), so the cache doesn't answer it.
    const later = Date.now() + 8 * 86_400_000;
    await job("misc", "CI", ["ubuntu-latest"], [["Run the checks", 5]], later - 3_600_000);
    expect(await classifyJobTypes(env, installationId, later)).toBe(1);
    expect(run).toHaveBeenCalledTimes(2);
    const report = await jobTimesReport(createDb(env.DB), workspaceId);
    expect(report.workflows[0]!.jobs[0]!.type).toBe("other");
  });
});
