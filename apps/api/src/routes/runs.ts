import type { RequestContext } from "../request-context.ts";
import type { RequestInput } from "../effect/request.ts";
import { z } from "zod";
import { recentJobs } from "../reports/job-times.ts";
import { workflowJobSteps } from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { jobSource, listRuns, liveJobs, runJobs } from "../reports/runs.ts";
import { runFilterOptions } from "../reports/run-filters.ts";
import { parseRunFilters } from "@kinhin-relay/api-types";
import { jobFailure, runFailures } from "../reports/job-failures.ts";
import { jobWindow } from "./job-times.ts";
import { requireWindow } from "../reports/report-window.ts";
import { JOB_TIMING_RETENTION_DAYS } from "../time.ts";
import { AppError } from "@kinhin-relay/errors";

const Id = z.coerce.number().int().positive();
const FILTER_WINDOW = { maxDays: JOB_TIMING_RETENTION_DAYS, defaultDays: 14 };
const RunParams = z.object({ repositoryId: Id, runId: Id, runAttempt: Id });

// The History page: the workspace's workflow runs in a window (?from=&to=, or the last ?days=N,
// default 14), newest first; ?repo=&workflow= narrows it to one workflow. It and /jobs also take the
// run filters (src/reports/run-filters.ts); /filters is what each can be set to over the window.
// /live is the jobs still going, running or queued, for the Runners page.
// /:repositoryId/:runId/:runAttempt/jobs is one run attempt's jobs, for its expanded row. /jobs is
// every job a runner finished in a window (as above, default 14 days), newest first, for the Jobs view.
// /jobs/:jobId/steps is one job's steps, read from GitHub when its detail opens.
// /jobs/:jobId/failure is why one failed job failed, with the end of its log, for its detail.
// /:repositoryId/:runId/:runAttempt/failures is why the attempt's jobs failed, with log excerpts
// read from GitHub, for agents. Both answer only someone who can read the repo on GitHub.
export const runRoutes = {
  list: async (c: RequestContext, { query }: RequestInput) => {
    // `repo` and `workflow` together narrow it to one workflow, for its panel.
    const { repo, workflow } = query;
    const only = repo && workflow ? { repository: repo, workflow } : undefined;

    return await listRuns(
      c.var.db,
      c.var.workspace.id,
      jobWindow(query),
      only,
      parseRunFilters(query),
    );
  },
  // As far back as Usage reaches, though runs themselves go back only RAW_RETENTION_DAYS.
  filters: async (c: RequestContext, { query }: RequestInput) => {
    const window = requireWindow(query, FILTER_WINDOW);

    return await runFilterOptions(c.var.db, c.var.workspace.id, window);
  },
  live: async (c: RequestContext) => await liveJobs(c.var.db, c.var.workspace.id),
  jobs: async (c: RequestContext, { query }: RequestInput) => {
    return await recentJobs(c.var.db, c.var.workspace.id, jobWindow(query), parseRunFilters(query));
  },
  jobsSteps: async (c: RequestContext, { params }: RequestInput) => {
    const jobId = Id.safeParse(params.jobId);

    if (!jobId.success) throw new AppError("INVALID_REQUEST");
    const source = await jobSource(c.var.db, c.var.workspace.id, jobId.data);

    if (!source) throw new AppError("NOT_FOUND");
    const token = await appInstallationToken(c.env, source.installationId);

    return { steps: await workflowJobSteps(token, source.repository, jobId.data) };
  },
  jobsFailure: async (c: RequestContext, { params }: RequestInput) => {
    const jobId = Id.safeParse(params.jobId);

    if (!jobId.success) throw new AppError("INVALID_REQUEST");

    const failure = await jobFailure(
      c.var.db,
      c.env,
      c.var.workspace.id,
      c.var.user!.id,
      jobId.data,
    );

    if (!failure) throw new AppError("NOT_FOUND");

    return failure;
  },
  attemptJobs: async (c: RequestContext, { params }: RequestInput) => {
    const parsed = RunParams.safeParse(params);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");

    return await runJobs(c.var.db, c.var.workspace.id, parsed.data);
  },
  attemptFailures: async (c: RequestContext, { params }: RequestInput) => {
    const parsed = RunParams.safeParse(params);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");

    return await runFailures(c.var.db, c.env, c.var.workspace.id, c.var.user!.id, parsed.data);
  },
};
