import { Hono } from "hono";
import {
  refreshWorkspaceUsage,
  workspaceActionsUsage,
} from "../providers/minutes/actions-billing.ts";
import type { AppEnv } from "../app.ts";
import { freeCheckSavings } from "../checks/free-checks.ts";
import { usageReport } from "../ingest/job-timings.ts";
import { JOB_TIMING_RETENTION_DAYS, RAW_RETENTION_DAYS } from "../time.ts";
import { requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { pullRequestReport } from "../reports/pull-request-minutes.ts";
import { requireWindow, UtcOffset } from "../reports/report-window.ts";
import {
  BREAKDOWN_BY,
  BREAKDOWN_DEFAULT_ROWS,
  BREAKDOWN_MAX_ROWS,
  BREAKDOWN_SORTS,
  parsePullRequestSort,
  parseRunFilters,
  PULL_REQUEST_MAX_PAGE,
  PULL_REQUEST_PAGE,
} from "@relayrunner/api-types";
import { AppError } from "@relayrunner/errors";
import { z } from "zod";
import { breakdown } from "../reports/breakdown.ts";
import { routedTotals } from "../reports/routed-jobs.ts";
import { routerFlow } from "../reports/router-flow.ts";

const BreakdownQuery = z.object({
  by: z.enum(BREAKDOWN_BY),
  sort: z.enum(BREAKDOWN_SORTS).default("minutes"),
  limit: z.coerce.number().int().min(1).max(BREAKDOWN_MAX_ROWS).default(BREAKDOWN_DEFAULT_ROWS),
  perDay: z
    .enum(["0", "1"])
    .default("0")
    .transform((value) => value === "1"),
  utcOffset: UtcOffset,
  repo: z.string().trim().min(1).max(200).optional(),
});

const PullRequestQuery = z.object({
  repo: z.string().trim().min(1).optional(),
  sort: z.string().optional().transform(parsePullRequestSort),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(PULL_REQUEST_MAX_PAGE).default(PULL_REQUEST_PAGE),
});

// The Usage page: how many of the workspace's jobs ran under a minute, what GitHub's round-up
// to whole minutes cost, and how many jobs and minutes RelayRunner routed (src/reports/routed-jobs.ts), over ?from=&to= or the last ?days=N days (default 30), narrowed by the run
// filters (src/reports/run-filters.ts). /checks is what the free checks
// saved over the same range, for the Usage and Activity pages. /actions is each connected GitHub
// account's Actions minutes this billing cycle, read from GitHub billing (#116). /pull-requests is
// CI minutes per pull request (one ?repo=, in ?sort= order, a page at ?offset=&limit=). /flow is
// where jobs went through the router, for the flow chart. /breakdown is every job's minutes cut one way (one ?repo= at most), for agents and share cards
// (src/reports/breakdown.ts).
// As far back as job_timing_daily and activity_event keep.
const USAGE_RANGE = { maxDays: JOB_TIMING_RETENTION_DAYS, defaultDays: 30 };

export const usageRoutes = new Hono<AppEnv>()
  .get("/", requireUser, requireWorkspace, async (c) => {
    const query = c.req.query();
    const window = requireWindow(query, USAGE_RANGE);
    const filters = parseRunFilters(query);

    const [report, routed] = await Promise.all([
      usageReport(c.var.db, c.var.workspace.id, window, filters),
      routedTotals(c.var.db, c.var.workspace.id, window, filters),
    ]);

    return c.json({ ...report, routed });
  })
  // Each repo's jobs by how the router placed them and the provider that ran them
  // (src/reports/router-flow.ts). A range past RAW_RETENTION_DAYS reads its last days.
  .get("/flow", requireUser, requireWorkspace, async (c) => {
    const query = c.req.query();
    const window = requireWindow(query, USAGE_RANGE);

    return c.json(await routerFlow(c.var.db, c.var.workspace.id, window, parseRunFilters(query)));
  })
  // CI minutes per pull request (src/reports/pull-request-minutes.ts), as far back as job_timing
  // keeps its own rows.
  .get("/pull-requests", requireUser, requireWorkspace, async (c) => {
    const query = c.req.query();
    const parsed = PullRequestQuery.safeParse(query);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const window = requireWindow(query, { ...USAGE_RANGE, maxDays: RAW_RETENTION_DAYS });
    const { repo, ...page } = parsed.data;

    return c.json(
      await pullRequestReport(c.var.db, c.var.workspace.installationId, window, {
        repository: repo,
        agent: parseRunFilters(query).agent,
        ...page,
      }),
    );
  })
  .get("/breakdown", requireUser, requireWorkspace, async (c) => {
    const query = c.req.query();
    const parsed = BreakdownQuery.safeParse(query);

    if (!parsed.success) throw new AppError("INVALID_REQUEST");
    const window = requireWindow(query, { ...USAGE_RANGE, maxDays: RAW_RETENTION_DAYS });

    return c.json(
      await breakdown(c.var.db, c.var.workspace.id, window, {
        ...parsed.data,
        filters: parseRunFilters(query),
      }),
    );
  })
  .get("/checks", requireUser, requireWorkspace, async (c) => {
    const window = requireWindow(c.req.query(), USAGE_RANGE);

    return c.json(await freeCheckSavings(c.var.db, c.var.workspace.id, window));
  })
  .get("/actions", requireUser, requireWorkspace, async (c) => {
    return c.json(await workspaceActionsUsage(c.var.db, c.var.workspace.id));
  })
  // Reads GitHub billing again now (at most once a minute per account), then answers as GET does.
  .post("/actions/refresh", requireUser, requireWorkspace, async (c) => {
    await refreshWorkspaceUsage(c.env, c.var.workspace.id);

    return c.json(await workspaceActionsUsage(c.var.db, c.var.workspace.id));
  });
