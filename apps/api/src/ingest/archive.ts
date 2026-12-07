// The CI history archive (archive/README.md): rows the hourly cleanup is about to delete from D1
// go to Basin streams first, so history past D1's raw window lives in R2.
import type { Pipeline } from "cloudflare:pipelines";
import { and, asc, getTableColumns, lt, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { log } from "../log.ts";

const jobs = schema.jobTiming;
const runs = schema.workflowRun;

// Rows per send and per read: well under a stream's 5 MB request limit.
const PAGE = 1_000;

// Pages of runs per hourly run; past that the next run carries on.
const RUN_PAGES = 10;

/** One job, as archive/ci_jobs.schema.json declares it. */
export type ArchivedJob = ReturnType<typeof archivedJob>;

/** One run attempt, as archive/ci_runs.schema.json declares it. */
export type ArchivedRun = ReturnType<typeof archivedRun>;

/** The archive's streams. Either may be unbound, and then its rows aren't archived. */
export interface ArchiveStreams {
  jobs?: Pipeline<ArchivedJob>;
  runs?: Pipeline<ArchivedRun>;
}

export function archivedJob(row: typeof jobs.$inferSelect) {
  return {
    job_id: row.id,
    run_id: row.runId,
    run_attempt: row.runAttempt,
    installation_id: row.installationId,
    repository_id: row.repositoryId,
    repository: row.repositoryFullName,
    workflow: row.workflowName,
    name: row.name,
    labels: row.labels,
    conclusion: row.conclusion,
    runner_name: row.runnerName,
    runner_group: row.runnerGroupName,
    machine_id: row.machineId,
    queued_at_ms: row.queuedAt?.getTime() ?? null,
    started_at_ms: row.startedAt?.getTime() ?? null,
    completed_at_ms: row.completedAt?.getTime() ?? null,
    ran_steps: row.ranSteps,
    failed_step: row.failedStep,
    steps: row.steps,
    usage: row.usage,
  };
}

export function archivedRun(row: typeof runs.$inferSelect) {
  return {
    run_id: row.id,
    run_attempt: row.runAttempt,
    installation_id: row.installationId,
    repository_id: row.repositoryId,
    repository: row.repositoryFullName,
    workflow: row.workflowName,
    workflow_id: row.workflowId,
    workflow_path: row.workflowPath,
    default_branch: row.defaultBranch,
    title: row.displayTitle,
    event: row.event,
    actor: row.actorLogin,
    started_by_id: row.startedById,
    started_by: row.startedByLogin,
    triggered_by_id: row.triggeredById,
    triggered_by: row.triggeredByLogin,
    head_branch: row.headBranch,
    head_sha: row.headSha,
    pull_request_number: row.pullRequestNumber,
    agent: row.agent,
    status: row.status,
    conclusion: row.conclusion,
    run_started_at_ms: row.runStartedAt?.getTime() ?? null,
    updated_at_ms: row.githubUpdatedAt.getTime(),
  };
}

/** Sends rows, saying whether they went. A failure is logged, and the caller keeps its rows. */
async function send<T extends Record<string, unknown>>(stream: Pipeline<T>, rows: T[]) {
  try {
    await stream.send(rows);

    return true;
  } catch (error) {
    log.warn("archive.send_failed", "archive rows not sent", { rows: rows.length, error });

    return false;
  }
}

/**
 * Archives every job that finished in [start, end), the day rollUpJobTimings is about to delete.
 * Returns false when a send failed, and the day should stay in D1 for the next run.
 */
export async function archiveJobDay(
  db: Db,
  stream: Pipeline<ArchivedJob>,
  start: number,
  end: number,
) {
  // job_timing_completed_idx, read in (completed_at, id) order so each page starts after the last.
  let after: [number, number] = [start, 0];

  for (;;) {
    const rows = await db
      .select()
      .from(jobs)
      .where(
        and(
          sql`(${jobs.completedAt}, ${jobs.id}) > (${after[0]}, ${after[1]})`,
          lt(jobs.completedAt, new Date(end)),
        ),
      )
      .orderBy(asc(jobs.completedAt), asc(jobs.id))
      .limit(PAGE);

    if (rows.length === 0) return true;

    if (!(await send(stream, rows.map(archivedJob)))) return false;
    const last = rows.at(-1)!;
    after = [last.completedAt!.getTime(), last.id];
  }
}

/**
 * Archives and deletes runs last updated before `cutoff`, a page at a time, each page deleted only
 * once it's sent. Returns how many rows went.
 */
export async function archiveOldRuns(db: Db, stream: Pipeline<ArchivedRun>, cutoff: Date) {
  let deleted = 0;

  for (let i = 0; i < RUN_PAGES; i += 1) {
    // workflow_run_updated_idx.
    const rows = await db
      .select({ rowid: sql<number>`rowid`, ...getTableColumns(runs) })
      .from(runs)
      .where(lt(runs.githubUpdatedAt, cutoff))
      .orderBy(asc(runs.githubUpdatedAt))
      .limit(PAGE);

    if (rows.length === 0 || !(await send(stream, rows.map(archivedRun)))) break;

    // One bound parameter, under D1's limit, however many rows.
    const result = await db.run(
      sql`delete from ${runs} where rowid in (select value from json_each(${JSON.stringify(rows.map((row) => row.rowid))}))`,
    );

    deleted += result.meta.changes ?? 0;

    if (rows.length < PAGE) break;
  }

  return deleted;
}
