import type { WorkflowRunPoint } from "@kinhin-relay/api-types";
import { describe, expect, test } from "vitest";
import {
  groupRuns,
  jobTimeByRunner,
  lastJobs,
  median,
  runValue,
  typicalRun,
} from "./workflow-runs";

type Job = WorkflowRunPoint["jobs"][number];

const job = (name: string, environment: string, startMs: number, endMs: number): Job => ({
  name,
  environment,
  startMs,
  endMs,
  ms: endMs - startMs,
  waitMs: startMs,
  usd: null,
});

const run = (runId: number, jobs: Job[], evaluation = false): WorkflowRunPoint => ({
  runId,
  runAttempt: 1,
  at: runId * 1000,
  ms: Math.max(...jobs.map((each) => each.endMs)),
  usd: null,
  environment: null,
  evaluation,
  jobs,
});

// Lint on a provider, the contract check pinned to GitHub: every run uses two runners.
const runs = [
  run(1, [job("lint", "boat", 5_000, 60_000), job("contract", "github", 0, 44_000)]),
  run(2, [job("lint", "github", 2_000, 140_000), job("contract", "github", 0, 41_000)]),
  run(3, [job("lint", "github", 3_000, 150_000), job("contract", "github", 0, 160_000)]),
];

describe("a workflow's runs", () => {
  test("names the job that finishes last most often", () => {
    expect(lastJobs({ runs })).toEqual([
      { name: "lint", runs: 2 },
      { name: "contract", runs: 1 },
    ]);
  });

  test("draws a typical run from each job's median start and finish", () => {
    expect(typicalRun({ runs, jobs: ["lint", "contract"] })).toEqual([
      { name: "lint", startMs: 3_000, endMs: 140_000 },
      { name: "contract", startMs: 0, endMs: 44_000 },
    ]);
    expect(median([])).toBeNull();
  });

  test("sums job time by runner for the volume bars, across runners in one run", () => {
    expect(Object.fromEntries(jobTimeByRunner(runs.slice(0, 2)))).toEqual({
      boat: 55_000,
      github: 44_000 + 138_000 + 41_000,
    });
  });

  test("groups crowded runs into bars, the last taking what's left", () => {
    expect(groupRuns([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });

  test("charts a run's wait as its longest-waiting job's", () => {
    expect(runValue(runs[0]!, "wait")).toBe(5_000);
    expect(runValue(runs[0]!, "time")).toBe(60_000);
  });
});
