import type { WebhookMessage } from "@kinhin-relay/github-webhooks";
import { and, asc, eq, gte, isNotNull, isNull, lt, ne, not, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Environment } from "@kinhin-relay/api-types";
import { type PriceBook, providerOfEnvironment } from "@kinhin-relay/providers";
import { type Db, prepare, schema } from "../db/index.ts";
import { routedDayRollup } from "../reports/routed-jobs.ts";
import { purgeBefore } from "./purge.ts";
import { BILLED_MINUTES, DURATION_MS, PICK } from "../reports/job-sql.ts";
import { environmentFor, nameMachines } from "../reports/environments.ts";
import { jobPerMinute } from "../reports/provider-report.ts";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { KINHIN_RELAY_LABEL } from "../routing/labels.ts";
import { jobFilterSql } from "../reports/run-filters.ts";
import { hasRunFilters, type RunFilters } from "@kinhin-relay/api-types";
import {
  classRate,
  cents,
  GITHUB_HOSTED_GROUP,
  pricePeriods,
  rateFor,
  type RunnerClass,
  runnerClass,
  SHORT_JOB_SECONDS,
} from "../reports/runner-rates.ts";
import type { Env } from "../env.ts";
import { type Window, windowDays } from "../reports/report-window.ts";
import { stepTimes } from "../reports/step-phases.ts";
import { jobAnnotations } from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { countsAsJob, jobCountUpsert } from "./job-counts.ts";
import { providerSpendUpsert } from "../providers/prices/provider-spend.ts";
import { hostedRunner, runnerWaitUpsert } from "./runner-waits.ts";
import type { InstallationLookup } from "../github/installations.ts";
import { parseDate } from "./jobs.ts";
import { loadPriceBook } from "../providers/prices/prices.ts";
import { archiveJobDay, type ArchiveStreams } from "./archive.ts";
import {
  DAY_MS,
  JOB_TIMING_RETENTION_DAYS,
  LIVE_DAYS,
  RAW_RETENTION_DAYS,
  utcDay,
} from "../time.ts";

type WorkflowJobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;

const table = schema.jobTiming;
const daily = schema.jobTimingDaily;

const {
  aiUsageDay,
  jobCount,
  jobCountDay,
  jobCountHour,
  providerSpendMonth,
  pullRequestPaths,
  runnerWaitDay,
  signalDay,
} = schema;

/**
 * The runner added from GitHub (Runners page) that took a job, by the runner's name, so its jobs
 * show under it even when they asked for it by hand (`runs-on: self-hosted`) rather than through a
 * route. Runner names are unique in an org, and a repo-level runner only takes its own repo's jobs.
 */
function addedRunner(
  installationId: number,
  repositoryId: number,
  runnerName: string | null,
  runnerGroupName: string | null | undefined,
) {
  if (!runnerName || runnerGroupName === GITHUB_HOSTED_GROUP) return null;
  const m = schema.machine;

  return sql`(select ${m.id} from ${m} where ${m.installationId} = ${installationId}
    and ${m.source} = 'github' and ${m.name} = ${runnerName} and ${m.revokedAt} is null
    and (${m.githubRepositoryId} is null or ${m.githubRepositoryId} = ${repositoryId}) limit 1)`;
}

/**
 * Puts the jobs a runner ran before it was added from GitHub under it, matched by name like
 * addedRunner, so its history shows from the day it's added.
 */
export async function claimRunnerJobs(
  db: Db,
  machine: {
    id: string;
    installationId: number | null;
    name: string;
    githubRepositoryId: number | null;
  },
) {
  if (!machine.installationId) return;
  await db
    .update(table)
    .set({ machineId: machine.id })
    .where(
      and(
        eq(table.installationId, machine.installationId),
        eq(table.runnerName, machine.name),
        isNull(table.machineId),
        sql`coalesce(${table.runnerGroupName}, '') <> ${GITHUB_HOSTED_GROUP}`,
        machine.githubRepositoryId === null
          ? undefined
          : eq(table.repositoryId, machine.githubRepositoryId),
      ),
    );
}

// The runner's annotation on a job that ran past its `timeout-minutes`.
const TIMEOUT_ANNOTATION = /exceeded the maximum execution time/i;

/**
 * The job message with `timed_out` for a job that hit its `timeout-minutes`. GitHub reports such a
 * job as cancelled, the same as a cancel by hand or by a concurrency group, and only the runner's
 * annotation tells them apart, so a cancelled job that a runner took reads its annotations. The
 * message comes back unchanged when it isn't one or GitHub can't be read.
 */
export async function withTimeout(
  env: Pick<Env, "GITHUB_APP_ID" | "GITHUB_APP_PRIVATE_KEY">,
  db: Db,
  message: WorkflowJobMessage,
  lookup: InstallationLookup,
): Promise<WorkflowJobMessage> {
  const { job, installationId } = message;

  if (message.action !== "completed" || job.conclusion !== "cancelled") return message;

  if (!job.runnerName || !installationId || !lookup.installation) return message;

  try {
    const token = await appInstallationToken(env, installationId);
    const annotations = await jobAnnotations(token, message.repository.fullName, job.id);

    if (!annotations.some((each) => TIMEOUT_ANNOTATION.test(each))) return message;

    return { ...message, job: { ...job, conclusion: "timed_out" } };
  } catch {
    return message;
  }
}

/**
 * Stores a job's timing, for every job in a connected repo, whoever's runner it asked for. Each
 * delivery carries the job's whole state, so `queued` writes the row, `in_progress` adds its runner
 * and start, and `completed` its finish and conclusion. A finished row never changes again, so an
 * unordered or redelivered webhook never rewinds it. Rows still going (no completedAt) are what the
 * Runs page shows while a run is live; every report reads finished rows only. Skipped when the
 * installation has no row yet.
 *
 * Returns the job's run time when this delivery is the one that recorded a job a runner ran
 * finishing (picks and skipped jobs left out), so the caller can log it once; otherwise null.
 */
export async function recordJobTiming(
  db: Db,
  message: WorkflowJobMessage,
  lookup: InstallationLookup,
): Promise<FinishedRun | null> {
  const { installationId, repository } = message;

  if (!installationId || !lookup.installation) return null;

  // A skipped job never ran, and every report leaves it out (job-sql.ts), so it gets no row. Most
  // never reach the queue (the ingress drops them). One seen while queued drops that open row, so
  // the Runs page doesn't show it as still going.
  if (message.job.conclusion === "skipped") {
    await db.delete(table).where(and(eq(table.id, message.job.id), isNull(table.completedAt)));

    return null;
  }

  const { job, completedAt, queuedAt, startedAt, values } = jobTimingValues(
    installationId,
    repository,
    message.job,
  );

  const started = {
    runnerName: sql`coalesce(excluded.runner_name, ${table.runnerName})`,
    runnerGroupName: sql`coalesce(excluded.runner_group_name, ${table.runnerGroupName})`,
    machineId: sql`coalesce(${table.machineId}, excluded.machine_id)`,
    queuedAt: sql`coalesce(${table.queuedAt}, excluded.queued_at)`,
    startedAt: sql`coalesce(excluded.started_at, ${table.startedAt})`,
    updatedAt: sql`excluded.updated_at`,
  };

  const [written] = await db
    .insert(table)
    .values(values)
    .onConflictDoUpdate({
      target: table.id,
      // Before it finishes, a delivery leaves completed_at and the finish out of the update: four
      // indexes hold completed_at, and D1 bills a write to each index an update names.
      set: completedAt
        ? {
            ...started,
            conclusion: sql`excluded.conclusion`,
            completedAt: sql`excluded.completed_at`,
            ranSteps: sql`excluded.ran_steps`,
            failedStep: sql`excluded.failed_step`,
            steps: sql`excluded.steps`,
          }
        : started,
      setWhere: sql`${table.completedAt} is null`,
    })
    // A row comes back only when this delivery wrote it, so a redelivered `completed` returns
    // nothing and the job is counted once.
    .returning({ id: table.id });

  if (written && completedAt && countsAsJob(job.conclusion, job.labels)) {
    const finishedJob = {
      installationId,
      runner: hostedRunner(job.labels, job.runnerGroupName ?? null),
      runnerName: job.runnerName,
      queuedAt,
      startedAt,
      completedAt,
      ranSteps: job.ranSteps ?? null,
      conclusion: job.conclusion,
    };

    try {
      const spend = await providerSpendUpsert(db, finishedJob);
      const wait = runnerWaitUpsert(db, finishedJob);
      // One round trip for every rollup the job counts toward.
      await db.batch([
        jobCountUpsert(db, installationId, job.conclusion, completedAt),
        ...(wait ? [wait] : []),
        ...(spend ? [spend.upsert] : []),
      ] as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
    } catch (error) {
      // The row says the job is finished, so the queue's retry would skip the rollups and the job
      // would never be counted. Reopen it so the retry writes it, and counts it, again.
      await db.update(table).set({ completedAt: null }).where(eq(table.id, job.id));
      throw error;
    }

    if (startedAt && job.runnerName) return finishedRun(startedAt, completedAt);
  }

  return null;
}

/** A finished job's run time, and the minutes GitHub bills for it (as BILLED_MINUTES). */
export interface FinishedRun {
  runMs: number;
  billedMinutes: number;
}

function finishedRun(startedAt: Date, completedAt: Date): FinishedRun {
  const runMs = Math.max(0, completedAt.getTime() - startedAt.getTime());

  return { runMs, billedMinutes: Math.max(1, Math.ceil(runMs / 60_000)) };
}

/** A job's job_timing row from its workflow_job payload. Also how imported jobs are written. */
export function jobTimingValues(
  installationId: number,
  repository: WorkflowJobMessage["repository"],
  delivered: WorkflowJobMessage["job"],
) {
  // An ingress that predates the parser's fix passes GitHub's "" for "no runner" through.
  const job = {
    ...delivered,
    runnerName: delivered.runnerName || null,
    runnerGroupName: delivered.runnerGroupName || null,
  };

  const finished = job.status === "completed";
  const completedAt = finished ? parseDate(job.completedAt) : null;
  const queuedAt = parseDate(job.createdAt);
  const startedAt = parseDate(job.startedAt);

  return {
    job,
    finished,
    completedAt,
    queuedAt,
    startedAt,
    values: {
      id: job.id,
      installationId,
      repositoryId: repository.id,
      repositoryFullName: repository.fullName,
      runId: job.runId,
      runAttempt: job.runAttempt,
      workflowName: job.workflowName,
      name: job.name,
      labels: job.labels,
      conclusion: finished ? job.conclusion : null,
      runnerName: job.runnerName,
      runnerGroupName: job.runnerGroupName ?? null,
      machineId: addedRunner(installationId, repository.id, job.runnerName, job.runnerGroupName),
      queuedAt,
      startedAt,
      completedAt,
      ranSteps: finished ? (job.ranSteps ?? null) : null,
      failedStep: finished ? failedStep(job.steps) : null,
      steps: finished ? stepTimes(job.steps) : null,
    },
  };
}

/** The first step of a finished job that failed, as "3. Run tests", or null when none did. */
export function failedStep(
  steps: { name: string; number: number; conclusion: string | null }[] = [],
) {
  const step = steps.find((each) => each.conclusion === "failure");

  return step ? `${step.number}. ${step.name}` : null;
}

// Days rolled up per hourly run, so a backlog clears over a few runs instead of one long one.
const ROLLUP_DAYS_PER_RUN = 10;

// A job GitHub never said finished (a lost `completed` webhook) is dropped this long after it was
// first seen: past a day in the queue and five days running, GitHub has given up on it too.
const UNFINISHED_RETENTION_DAYS = 7;

/**
 * The hourly cleanup: rolls finished jobs past RAW_RETENTION_DAYS up into job_timing_daily, drops
 * daily rows, job counts, signal days, runner waits and provider spend months past the report's
 * range, drops pull request files past the raw range, and drops unfinished jobs GitHub has given up on. Returns how many job_timing rows went.
 */
export async function purgeOldJobTimings(
  db: Db,
  now = Date.now(),
  archive: ArchiveStreams = {},
): Promise<number> {
  // Rolled up first, so a day that has just aged out of the report's range goes in this run.
  const finished = await rollUpJobTimings(db, now, archive);
  const retained = new Date(now - JOB_TIMING_RETENTION_DAYS * DAY_MS);

  const [unfinished] = await Promise.all([
    purgeBefore(
      db,
      table,
      table.createdAt,
      new Date(now - UNFINISHED_RETENTION_DAYS * DAY_MS),
      isNull(table.completedAt),
    ),
    purgeBefore(db, daily, daily.day, retained),
    purgeBefore(db, jobCountHour, jobCountHour.hour, retained),
    purgeBefore(db, jobCount, jobCount.hour, retained),
    purgeBefore(db, jobCountDay, jobCountDay.day, retained),
    purgeBefore(db, signalDay, signalDay.day, retained),
    purgeBefore(db, runnerWaitDay, runnerWaitDay.day, retained),
    purgeBefore(db, aiUsageDay, aiUsageDay.day, retained),
    // Pull request files are read back for the last LIVE_DAYS; a pull request still running past
    // that is read again.
    purgeBefore(
      db,
      pullRequestPaths,
      pullRequestPaths.readAt,
      new Date(now - (LIVE_DAYS + 1) * DAY_MS),
    ),
    // Spend limits only read the current month; older months go once they start before the range.
    purgeBefore(db, providerSpendMonth, providerSpendMonth.month, retained),
  ]);

  return finished + unfinished;
}

/**
 * Moves each UTC day of finished jobs older than RAW_RETENTION_DAYS out of job_timing and into
 * job_timing_daily (and its routed jobs into routed_job_day), oldest first, up to ROLLUP_DAYS_PER_RUN days. Each day's sums and its delete
 * run as one batch, which D1 runs as a transaction, so no job is ever counted twice or lost. A
 * day already partly rolled up (a job that finished late) adds to its rows. Jobs the report
 * doesn't count (skipped, or never run) are dropped from D1. With the archive bound, every job of
 * the day goes to it first (src/ingest/archive.ts), and a day that doesn't send stays for the next
 * run. Returns how many rows went.
 */
export async function rollUpJobTimings(
  db: Db,
  now = Date.now(),
  archive: ArchiveStreams = {},
): Promise<number> {
  const cutoff = new Date(utcDay(now - RAW_RETENTION_DAYS * DAY_MS));
  const d1 = db.$client;
  let moved = 0;

  for (let i = 0; i < ROLLUP_DAYS_PER_RUN; i += 1) {
    // job_timing_completed_idx.
    const [oldest] = await db
      .select({ completedAt: table.completedAt })
      .from(table)
      .where(lt(table.completedAt, cutoff))
      .orderBy(asc(table.completedAt))
      .limit(1);

    if (!oldest?.completedAt) break;
    const start = utcDay(oldest.completedAt.getTime());
    const end = start + DAY_MS;

    if (archive.jobs && !(await archiveJobDay(db, archive.jobs, start, end))) break;

    const [, , deleted] = await d1.batch([
      d1.prepare(ROLLUP_SQL).bind(start, end),
      prepare(db, routedDayRollup(db, start, end)),
      d1
        .prepare("delete from job_timing where completed_at >= ?1 and completed_at < ?2")
        .bind(start, end),
    ]);

    moved += deleted.meta.changes ?? 0;
  }

  return moved;
}

// One day's counted jobs (the same filter and sums as usageReport), added to job_timing_daily.
// The upsert's SELECT needs a WHERE for SQLite to parse its ON CONFLICT.
const ROLLUP_SQL = `
  insert into job_timing_daily (
    installation_id, day, repository_id, repository_full_name, labels, runner_group_name,
    jobs, short_jobs, run_ms, billed_minutes, short_billed_minutes
  )
  select installation_id, ?1, repository_id, max(repository_full_name), labels, runner_group,
    count(*), sum(run_ms < ${SHORT_JOB_SECONDS * 1000}), sum(run_ms), sum(billed),
    sum(case when run_ms < ${SHORT_JOB_SECONDS * 1000} then billed else 0 end)
  from (
    select installation_id, repository_id, repository_full_name, labels,
      coalesce(runner_group_name, '') as runner_group,
      max(0, completed_at - started_at) as run_ms,
      max(1, (max(0, completed_at - started_at) + 59999) / 60000) as billed
    from job_timing
    where completed_at >= ?1 and completed_at < ?2
      and started_at is not null and runner_name is not null
      and coalesce(conclusion, '') != 'skipped'
  )
  where true
  group by installation_id, repository_id, labels, runner_group
  on conflict (installation_id, day, repository_id, labels, runner_group_name) do update set
    repository_full_name = excluded.repository_full_name,
    jobs = jobs + excluded.jobs,
    short_jobs = short_jobs + excluded.short_jobs,
    run_ms = run_ms + excluded.run_ms,
    billed_minutes = billed_minutes + excluded.billed_minutes,
    short_billed_minutes = short_billed_minutes + excluded.short_billed_minutes`;

// The per-job sums a report row carries, all starting at zero.
const COUNTERS = [
  "jobs",
  "shortJobs",
  "runSeconds",
  "billedMinutes",
  "shortBilledMinutes",
  "cost",
  "shortCost",
  "roundingCost",
] as const;

type Counters = Record<(typeof COUNTERS)[number], number>;

export interface UsageRow extends Counters {
  /** The runner environment's key, as on Performance › Runners. */
  key: string;
  label: string;
  /** The runner's size, when its label or machine says. */
  size?: Environment["size"];
  /** USD per minute in a private repo. */
  perMinute: number;
}

export interface UsageReport {
  days: number;
  shortJobSeconds: number;
  /**
   * runSeconds: time the jobs ran. billedMinutes: after rounding each job up. shortBilledMinutes:
   * the billed minutes of jobs under a minute. cost, shortCost: estimated USD after free
   * public-repo minutes. roundingCost: what rounding up added on top of the time run.
   */
  totals: Counters;
  byRunner: UsageRow[];
  /** Repos with the most short-job cost first. */
  byRepository: {
    repository: string;
    private: boolean | null;
    jobs: number;
    shortJobs: number;
    shortCost: number;
  }[];
  /**
   * How long the jobs ran, shortest first: jobs under `under` seconds and at least the previous
   * bucket's, the last (`under: null`) the rest. Read from jobs' own rows only, so a range past
   * RAW_RETENTION_DAYS has fewer jobs here than in `totals`.
   */
  lengths: { under: number | null; jobs: number }[];
}

// The usage report's job length buckets, in seconds.
const LENGTH_BUCKETS = [10, 30, 60, 120, 300, 600, 1800];

/**
 * The workspace's finished jobs in the window: how many ran under a minute, and what
 * GitHub's round-up cost. Counts only jobs a runner ran (not skipped, not cancelled while queued).
 * Sums are grouped by the columns runnerClass reads, so classification happens per group, not per
 * job. Jobs past RAW_RETENTION_DAYS come from job_timing_daily, whole days only: the range's
 * first, partial day is left out of those.
 */
export async function usageReport(
  db: Db,
  workspaceId: string,
  window: Window,
  filters: RunFilters = {},
): Promise<UsageReport> {
  const now = Date.now();
  const book = await loadPriceBook(db, now);
  // The daily sums don't know who or what started a job, so a filtered report reads jobs' own rows
  // only, the last RAW_RETENTION_DAYS.
  const filtered = hasRunFilters(filters);

  const [recent, older] = await Promise.all([
    recentUsage(db, book, workspaceId, window, filters),
    filtered ? [] : dailyUsage(db, book, workspaceId, window),
  ]);

  // Only job_timing's own rows have lengths: jobs under each edge, less those under the one before.
  const under = [
    ...LENGTH_BUCKETS.map((_, i) => total(recent, (row) => row.under[i]!)),
    total(recent, (row) => Number(row.jobs)),
  ];

  const lengths = [...LENGTH_BUCKETS, null].map((edge, i) => ({
    under: edge,
    jobs: under[i]! - (under[i - 1] ?? 0),
  }));

  const rows = [...recent, ...older];

  const totals = zero();
  const byRunner = new Map<string, UsageRow>();
  const envs = new Map<string, Environment>();
  const byRepository = new Map<string, UsageReport["byRepository"][number]>();
  // Label sets repeat across repos and price periods: read each once.
  const runners = new Map<string, Runner>();

  for (const row of rows) {
    const runner = runnerFor(runners, book, row, now);
    const isPublic = row.private === false;

    const perMinute =
      jobPerMinute(
        book,
        runner.provider,
        runner.env,
        row.labels,
        row.runnerGroupName,
        row.pricedAt,
        isPublic,
      ) ?? rateFor(book, runner.cls, row.private, row.pricedAt);

    const runSeconds = Number(row.runMs) / 1000;
    const billedMinutes = Number(row.billedMinutes);
    const shortBilledMinutes = Number(row.shortBilledMinutes);

    const sums: Counters = {
      jobs: Number(row.jobs),
      shortJobs: Number(row.shortJobs),
      runSeconds,
      billedMinutes,
      shortBilledMinutes,
      cost: billedMinutes * perMinute,
      shortCost: shortBilledMinutes * perMinute,
      roundingCost: (billedMinutes - runSeconds / 60) * perMinute,
    };

    add(totals, sums);
    const { env } = runner;
    envs.set(env.key, envs.get(env.key) ?? env);

    const byEnv = byRunner.get(env.key) ?? {
      key: env.key,
      label: env.label,
      perMinute: runner.perMinute,
      ...zero(),
    };

    add(byEnv, sums);
    byRunner.set(env.key, byEnv);

    const repo = byRepository.get(row.repository) ?? {
      repository: row.repository,
      private: row.private ?? null,
      jobs: 0,
      shortJobs: 0,
      shortCost: 0,
    };

    repo.jobs += sums.jobs;
    repo.shortJobs += sums.shortJobs;
    repo.shortCost += sums.shortCost;
    byRepository.set(row.repository, repo);
  }

  // Machines by their names and sizes.
  await nameMachines(db, workspaceId, envs);

  for (const row of byRunner.values()) {
    const env = envs.get(row.key)!;
    row.label = env.label;

    if (env.size) row.size = env.size;
  }

  return {
    days: windowDays(window),
    shortJobSeconds: SHORT_JOB_SECONDS,
    totals: rounded(totals),
    byRunner: [...byRunner.values()]
      .map(rounded)
      .sort((a, b) => b.shortCost - a.shortCost || b.jobs - a.jobs),
    byRepository: [...byRepository.values()]
      .map((repo) => ({ ...repo, shortCost: cents(repo.shortCost) }))
      .sort((a, b) => b.shortCost - a.shortCost || b.shortJobs - a.shortJobs)
      .slice(0, 10),
    lengths,
  };
}

// The usage report's sums from job_timing, for jobs that finished in the window, with the moment
// their prices are read at.
async function recentUsage(
  db: Db,
  book: PriceBook,
  workspaceId: string,
  { from, to }: Window,
  filters: RunFilters,
) {
  const prices = pricePeriods(book, table.completedAt, from, to);
  const durationMs = DURATION_MS;
  const billed = BILLED_MINUTES;
  const isShort = sql`(${durationMs} < ${SHORT_JOB_SECONDS * 1000})`;

  const rows = await db
    .select({
      period: prices.period,
      labels: table.labels,
      runnerGroupName: table.runnerGroupName,
      machineId: table.machineId,
      repository: table.repositoryFullName,
      private: schema.githubRepository.private,
      jobs: sql<number>`count(*)`,
      shortJobs: sql<number>`sum(${isShort})`,
      runMs: sql<number>`sum(${durationMs})`,
      billedMinutes: sql<number>`sum(${billed})`,
      shortBilledMinutes: sql<number>`sum(case when ${isShort} then ${billed} else 0 end)`,
      // Jobs under each LENGTH_BUCKETS edge, for the report's lengths.
      ...Object.fromEntries(
        LENGTH_BUCKETS.map((seconds) => [
          `under${seconds}`,
          sql<number>`sum(${durationMs} < ${seconds * 1000})`,
        ]),
      ),
    })
    .from(table)
    .innerJoin(schema.workspace, eq(schema.workspace.installationId, table.installationId))
    .leftJoin(schema.githubRepository, eq(schema.githubRepository.id, table.repositoryId))
    .where(
      and(
        eq(schema.workspace.id, workspaceId),
        gte(table.completedAt, new Date(from)),
        lt(table.completedAt, new Date(to)),
        isNotNull(table.startedAt),
        isNotNull(table.runnerName),
        ne(sql`coalesce(${table.conclusion}, '')`, "skipped"),
        not(PICK),
        jobFilterSql(filters),
      ),
    )
    .groupBy(
      ...prices.groupBy,
      table.labels,
      table.runnerGroupName,
      table.machineId,
      table.repositoryFullName,
      schema.githubRepository.private,
    );

  return rows.map(({ period, ...row }) => ({
    ...row,
    under: LENGTH_BUCKETS.map((seconds) =>
      Number((row as Record<string, unknown>)[`under${seconds}`]),
    ),
    pricedAt: prices.at(Number(period)),
  }));
}

// The same sums from job_timing_daily, for whole days that start in the window.
async function dailyUsage(db: Db, book: PriceBook, workspaceId: string, { from, to }: Window) {
  const prices = pricePeriods(book, daily.day, from, to);

  const rows = await db
    .select({
      period: prices.period,
      labels: daily.labels,
      runnerGroupName: daily.runnerGroupName,
      repository: daily.repositoryFullName,
      private: schema.githubRepository.private,
      jobs: sql<number>`sum(${daily.jobs})`,
      shortJobs: sql<number>`sum(${daily.shortJobs})`,
      runMs: sql<number>`sum(${daily.runMs})`,
      billedMinutes: sql<number>`sum(${daily.billedMinutes})`,
      shortBilledMinutes: sql<number>`sum(${daily.shortBilledMinutes})`,
    })
    .from(daily)
    .innerJoin(schema.workspace, eq(schema.workspace.installationId, daily.installationId))
    .leftJoin(schema.githubRepository, eq(schema.githubRepository.id, daily.repositoryId))
    .where(
      and(
        eq(schema.workspace.id, workspaceId),
        gte(daily.day, new Date(from)),
        lt(daily.day, new Date(to)),
        sql`lower(${daily.labels}) not like ${`%"${KINHIN_RELAY_LABEL}"%`}`,
      ),
    )
    .groupBy(
      ...prices.groupBy,
      daily.labels,
      daily.runnerGroupName,
      daily.repositoryFullName,
      schema.githubRepository.private,
    );

  return rows.map(({ period, ...row }) => ({
    ...row,
    runnerGroupName: row.runnerGroupName || null,
    // The daily sums don't keep the machine: older machine jobs count under their group.
    machineId: null,
    pricedAt: prices.at(Number(period)),
  }));
}

interface Runner {
  env: Environment;
  provider: string;
  cls: RunnerClass;
  /** What a minute costs there now, in a private repo, as the table shows it. */
  perMinute: number;
}

function runnerFor(
  runners: Map<string, Runner>,
  book: PriceBook,
  row: { labels: string[]; runnerGroupName: string | null; machineId: string | null },
  now: number,
): Runner {
  const id = `${JSON.stringify(row.labels)}\0${row.runnerGroupName ?? ""}\0${row.machineId ?? ""}`;
  let runner = runners.get(id);

  if (!runner) {
    const env = environmentFor(row.labels, row.runnerGroupName, row.machineId);
    const provider = providerOfEnvironment(env.key, isCatalogProvider);
    const cls = runnerClass(row.labels, row.runnerGroupName);

    const perMinute =
      jobPerMinute(book, provider, env, row.labels, row.runnerGroupName, now, false) ??
      classRate(book, cls, now);

    runner = { env, provider, cls, perMinute };
    runners.set(id, runner);
  }

  return runner;
}

const total = <T>(rows: T[], value: (row: T) => number) =>
  rows.reduce((sum, row) => sum + value(row), 0);

function zero(): Counters {
  return Object.fromEntries(COUNTERS.map((key) => [key, 0])) as Counters;
}

function add(into: Counters, sums: Counters) {
  for (const key of COUNTERS) into[key] += sums[key];
}

function rounded<T extends Counters>(row: T): T {
  return {
    ...row,
    cost: cents(row.cost),
    shortCost: cents(row.shortCost),
    roundingCost: cents(row.roundingCost),
    runSeconds: Math.round(row.runSeconds),
  };
}
