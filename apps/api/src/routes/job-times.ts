import type { RequestContext } from "../request-context.ts";
import type { RequestInput } from "../effect/request.ts";
import { z } from "zod";
import { DEFAULT_DAYS, jobRuns, MAX_DAYS, machineJobTimes } from "../reports/job-times.ts";
import { jobTypeTimes } from "../reports/job-type-times.ts";
import { performanceReport } from "../reports/runs.ts";
import { parseRunFilters } from "@kinhin-relay/api-types";
import { workflowReport } from "../reports/workflow-compare.ts";
import { MAX_RANGE_MS, runnerReport } from "../reports/runner-report.ts";
import { Epoch, requireWindow, UtcOffset } from "../reports/report-window.ts";
import { RAW_RETENTION_DAYS } from "../time.ts";
import { AppError } from "@kinhin-relay/errors";

/** A report's `?days=N`. */
const Days = z.coerce.number().int().min(1).max(MAX_DAYS).default(DEFAULT_DAYS);

/** A report's window (`?from=&to=` or `?days=N`), as far back as single jobs go. */
const JOB_WINDOW = { maxDays: RAW_RETENTION_DAYS, defaultDays: DEFAULT_DAYS };
export const jobWindow = (query: Record<string, string>) => requireWindow(query, JOB_WINDOW);

const DaysQuery = z.object({ days: Days });

const RunsQuery = z.object({
  repositoryId: z.coerce.number().int().positive(),
  // Left out for a job whose workflow has no name.
  workflow: z.string().min(1).optional(),
  name: z.string().min(1),
  // `name` is a matrix job's shared name: take in every leg.
  matrix: z.enum(["true", "false"]).default("false"),
});

const WorkflowQuery = z.object({
  repositoryId: z.coerce.number().int().positive(),
  // Left out for a workflow with no name.
  workflow: z.string().min(1).optional(),
});

const TypesQuery = z.object({ utcOffset: UtcOffset });

const RunnerQuery = z
  .object({
    // The window in epoch ms; `to` defaults to now.
    from: Epoch,
    to: Epoch.optional(),
    // A Performance environment key, such as `github:linux-2-core` or `machine:<id>`.
    key: z.string().min(1).max(500),
    utcOffset: UtcOffset,
  })
  .refine(({ from, to = Date.now() }) => from < to && to - from <= MAX_RANGE_MS);

// The Performance page: how long each workflow and job usually takes on each runner environment in
// a window: ?from=&to= (with ?priorFrom= for the trend), or the last ?days=N (default 14), narrowed
// by the run filters (src/reports/run-filters.ts). /runs is one job's runs, for its detail chart. /workflow is one workflow on every runner it ran on. /machines is
// each machine's typical job, for the Runners page. /runner is one runner's detail panel. /types
// is each job's run time by day with its type, for the Job types tab.
export const jobTimesRoutes = {
  list: async (c: RequestContext, { query }: RequestInput) => {
    const filters = parseRunFilters(query);

    return await performanceReport(c.var.db, c.var.workspace.id, jobWindow(query), filters);
  },
  runs: async (c: RequestContext, { query }: RequestInput) => {
    const parsed = RunsQuery.safeParse(query);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const window = jobWindow(query);
    const { repositoryId, workflow, name, matrix } = parsed.data;
    const job = { repositoryId, workflow: workflow ?? null, name, matrix: matrix === "true" };

    return await jobRuns(c.var.db, c.var.workspace.id, job, window);
  },
  workflow: async (c: RequestContext, { query }: RequestInput) => {
    const parsed = WorkflowQuery.safeParse(query);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const window = jobWindow(query);
    const { repositoryId, workflow = null } = parsed.data;

    const report = await workflowReport(
      c.var.db,
      c.var.workspace.id,
      { repositoryId, workflow },
      window,
    );

    if (!report) throw new AppError("NOT_FOUND");

    return report;
  },
  types: async (c: RequestContext, { query }: RequestInput) => {
    const parsed = TypesQuery.safeParse(query);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const window = jobWindow(query);
    const { utcOffset } = parsed.data;

    return await jobTypeTimes(c.var.db, c.var.workspace.id, window, { utcOffset });
  },
  machines: async (c: RequestContext, { query }: RequestInput) => {
    const parsed = DaysQuery.safeParse(query);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");

    return await machineJobTimes(c.var.db, c.var.workspace.id, parsed.data.days);
  },
  runner: async (c: RequestContext, { query }: RequestInput) => {
    const parsed = RunnerQuery.safeParse(query);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const { key, ...options } = parsed.data;

    return await runnerReport(c.var.db, c.var.workspace.id, key, options);
  },
};
