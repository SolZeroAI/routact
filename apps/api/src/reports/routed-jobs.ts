// What Kinhin Relay routed for a workspace: how many jobs and billed minutes a pick sent to a runner.
//
// A job was routed when a pick in its run attempt answered one of its `runs-on` labels. GitHub's
// "Re-run failed jobs" doesn't run a pick that passed again, so a later attempt with no pick of its
// own uses the latest earlier attempt's picks: the re-run job still goes where the router sent it.
// Picks themselves, skipped jobs and jobs no runner started aren't counted, as on the rest of the
// Usage page.
//
// job_timing keeps single jobs for RAW_RETENTION_DAYS. When the hourly rollup moves a day out of
// it, the day's routed jobs go into routed_job_day (routedDayRollup), which keeps every day for
// good, so a job is in one or the other, never both. route_decision outlives job_timing's rows, so
// the rule can still be read then.
import type { RoutedSums, RoutedTotals, RunFilters } from "@kinhin-relay/api-types";
import { hasRunFilters } from "@kinhin-relay/api-types";
import { sql, type SQLWrapper } from "drizzle-orm";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import { DAY_MS, RAW_RETENTION_DAYS, utcDay } from "../time.ts";
import { BILLED_MINUTES, inWorkspace, RAN, windowWhere } from "./job-sql.ts";
import type { ReportWindow, Window } from "./report-window.ts";
import { jobFilterSql } from "./run-filters.ts";

const job = schema.jobTiming;
const day = schema.routedJobDay;

/**
 * The route_decision id of the pick that routed a job_timing row, or null: the first pick of the
 * job's run attempt that answered one of its labels, or with no pick in that attempt, of the latest
 * earlier attempt that has one. Reads route_decision_pick_idx.
 */
export const jobRoutingPick = sql`(select d.id from route_decision as d
  where d.repository_id = ${job.repositoryId} and d.run_id = ${job.runId} and d.runner is not null
    and d.run_attempt = (select max(a.run_attempt) from route_decision as a
      where a.repository_id = ${job.repositoryId} and a.run_id = ${job.runId}
        and a.run_attempt <= ${job.runAttempt})
    and exists (select 1 from json_each(${job.labels}) as label
      where lower(label.value) = lower(d.runner))
  order by d.id limit 1)`;

/** Adds the routed jobs that finished in [start, end), one UTC day, to routed_job_day. */
export function routedDayRollup(db: Db, start: number, end: number) {
  return db
    .insert(day)
    .select(
      sql`select ${job.installationId}, ${start}, count(*), sum(${BILLED_MINUTES}) from ${job}
        where ${job.completedAt} >= ${start} and ${job.completedAt} < ${end} and ${RAN}
          and ${jobRoutingPick} is not null
        group by ${job.installationId}`,
    )
    .onConflictDoUpdate({
      target: [day.installationId, day.day],
      set: {
        jobs: sql`${day.jobs} + excluded.jobs`,
        billedMinutes: sql`${day.billedMinutes} + excluded.billed_minutes`,
      },
    });
}

/**
 * The workspace's routed jobs and minutes in the window, with the window before it for the trend
 * and everything kept. The trend is null when the window before reaches past what's kept. With run
 * filters, only single jobs are read, and nothing is reported as kept.
 */
export async function routedTotals(
  db: Db,
  workspaceId: string,
  window: ReportWindow,
  filters: RunFilters = {},
  now = Date.now(),
): Promise<RoutedTotals> {
  const filtered = hasRunFilters(filters);
  const cutoff = utcDay(now - RAW_RETENTION_DAYS * DAY_MS);

  const [recent, older] = await Promise.all([
    recentSums(db, workspaceId, window, filters, Math.min(window.prior.from, cutoff)),
    filtered ? null : daySums(db, workspaceId, window),
  ]);

  const add = (key: "all" | "current" | "prior"): RoutedSums => ({
    jobs: recent[key].jobs + (older?.[key].jobs ?? 0),
    minutes: recent[key].minutes + (older?.[key].minutes ?? 0),
  });

  const all = add("all");
  // Single jobs reach back to the rollup's cutoff, and routed_job_day's days before that.
  const earliest = older?.since ?? cutoff;
  const since = older?.since ?? recent.since;

  return {
    ...add("current"),
    prior: window.prior.from >= earliest ? add("prior") : null,
    kept: !filtered && since !== null && all.jobs > 0 ? { since: utcDay(since), ...all } : null,
  };
}

interface SumsRow {
  since: number | null;
  jobs: number | null;
  minutes: number | null;
  current_jobs: number | null;
  current_minutes: number | null;
  prior_jobs: number | null;
  prior_minutes: number | null;
}

/**
 * Sums of `jobs` and `minutes` (per row) over rows timed by `at`: all of them, and those in the
 * window and the window before, so one scan answers all three.
 */
function sumsSelect(at: SQLWrapper, jobs: SQLWrapper, minutes: SQLWrapper, window: ReportWindow) {
  const within = (value: SQLWrapper, { from, to }: Window) =>
    sql`sum(case when ${at} >= ${from} and ${at} < ${to} then ${value} else 0 end)`;

  return sql`select min(${at}) as since, sum(${jobs}) as jobs, sum(${minutes}) as minutes,
    ${within(jobs, window)} as current_jobs, ${within(minutes, window)} as current_minutes,
    ${within(jobs, window.prior)} as prior_jobs, ${within(minutes, window.prior)} as prior_minutes`;
}

const sumsOf = (row: SumsRow | undefined) => {
  const sums = (jobs: number | null | undefined, minutes: number | null | undefined) => ({
    jobs: Number(jobs ?? 0),
    minutes: Number(minutes ?? 0),
  });

  return {
    since: row?.since ? Number(row.since) : null,
    all: sums(row?.jobs, row?.minutes),
    current: sums(row?.current_jobs, row?.current_minutes),
    prior: sums(row?.prior_jobs, row?.prior_minutes),
  };
};

// job_timing's routed jobs that finished since `since`.
async function recentSums(
  db: Db,
  workspaceId: string,
  window: ReportWindow,
  filters: RunFilters,
  since: number,
) {
  const [row] = await db.all<SumsRow>(sql`
    ${sumsSelect(job.completedAt, sql`1`, BILLED_MINUTES, window)} from ${job}
    where ${windowWhere(workspaceId, new Date(since))} and ${jobFilterSql(filters)}
      and ${jobRoutingPick} is not null`);

  return sumsOf(row);
}

// routed_job_day's days, which hold each day's sums. Null until its migration has run.
async function daySums(db: Db, workspaceId: string, window: ReportWindow) {
  try {
    const [row] = await db.all<SumsRow>(sql`
      ${sumsSelect(day.day, day.jobs, day.billedMinutes, window)} from ${day}
      where ${inWorkspace(workspaceId, day.installationId)}`);

    return sumsOf(row);
  } catch (error) {
    if (isMissingTable(error)) return null;
    throw error;
  }
}
