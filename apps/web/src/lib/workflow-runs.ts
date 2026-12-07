// A workflow's runs as the workflow page reads them: which job ends them, and a typical run's shape.
import type { WorkflowReport, WorkflowRunPoint } from "@kinhin-relay/api-types";
import { interpolate } from "./chart-trend";

export type ChartMetric = "time" | "cost" | "wait";

export function median(values: number[]) {
  if (values.length === 0) return null;

  return interpolate(
    values.toSorted((a, b) => a - b),
    0.5,
  );
}

/** Jobs by how many runs they finished last in, most first. */
export function lastJobs(report: Pick<WorkflowReport, "runs">) {
  const counts = new Map<string, number>();

  for (const run of report.runs) {
    const end = Math.max(...run.jobs.map((job) => job.endMs));
    const names = new Set(run.jobs.filter((job) => job.endMs === end).map((job) => job.name));

    for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  return [...counts]
    .map(([name, runs]) => ({ name, runs }))
    .sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
}

/** Each job's median start and finish across the runs, from the run's start, in report order. */
export function typicalRun(report: Pick<WorkflowReport, "runs" | "jobs">) {
  return report.jobs.flatMap((name) => {
    const jobs = report.runs.flatMap((run) => {
      // A job's matrix legs on two runners are two entries; the run saw them as one span.
      const legs = run.jobs.filter((job) => job.name === name);

      return legs.length
        ? [
            {
              startMs: Math.min(...legs.map((job) => job.startMs)),
              endMs: Math.max(...legs.map((job) => job.endMs)),
            },
          ]
        : [];
    });

    if (jobs.length === 0) return [];

    return [
      {
        name,
        startMs: median(jobs.map((job) => job.startMs))!,
        endMs: median(jobs.map((job) => job.endMs))!,
      },
    ];
  });
}

/** A run's value on the chart: its time, its cost, or its longest-waiting job's wait. */
export function runValue(run: WorkflowRunPoint, metric: ChartMetric): number | null {
  if (metric === "cost") return run.usd;

  if (metric === "time") return run.ms;
  const waits = run.jobs.flatMap((job) => (job.waitMs === null ? [] : [job.waitMs]));

  return waits.length ? Math.max(...waits) : null;
}

/** Job time by runner key, summed over the runs given. */
export function jobTimeByRunner(runs: WorkflowRunPoint[]) {
  const byRunner = new Map<string, number>();

  for (const run of runs)
    for (const job of run.jobs)
      byRunner.set(job.environment, (byRunner.get(job.environment) ?? 0) + job.ms);

  return byRunner;
}

/** Consecutive runs `size` at a time, the last group taking what's left. */
export function groupRuns<T>(runs: T[], size: number): T[][] {
  const groups: T[][] = [];

  for (let i = 0; i < runs.length; i += size) groups.push(runs.slice(i, i + size));

  return groups;
}
