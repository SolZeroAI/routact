/**
 * Admin › Jobs: how many jobs finished across every installation, by result. Each job is counted
 * once, when job_timing first records it finished (src/ingest/job-timings.ts), into one rollup per
 * installation and hour (src/db/schema.ts). The report adds those up, so it never reads single jobs.
 */
import { usesKinhinRelay } from "../routing/labels.ts";
import { and, gte, notInArray, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";

const { jobCount } = schema;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const RESULTS = ["success", "failed", "cancelled"] as const;

type Result = (typeof RESULTS)[number];

type Counts = Record<Result, number>;

/** GitHub's conclusions that count as failed, as History's isFailure (apps/web/src/lib/runs.ts). */
export const FAILED_CONCLUSIONS = ["failure", "timed_out"];

/** Matches History's split: anything else that ended is cancelled. */
function resultOf(conclusion: string | null): Result {
  if (conclusion === "success") return "success";

  if (conclusion && FAILED_CONCLUSIONS.includes(conclusion)) return "failed";

  return "cancelled";
}

/**
 * Whether a finished job counts: skipped jobs never ran, and picks only route their run, so
 * neither does (like on the Usage page).
 */
export function countsAsJob(conclusion: string | null, labels: string[]) {
  return conclusion !== "skipped" && !usesKinhinRelay(labels);
}

/** The upsert adding a finished job to its installation's hour, to send in a batch. */
export function jobCountUpsert(
  db: Db,
  installationId: number,
  conclusion: string | null,
  completedAt: Date,
) {
  const hour = new Date(Math.floor(completedAt.getTime() / HOUR_MS) * HOUR_MS);
  const result = resultOf(conclusion);

  return db
    .insert(jobCount)
    .values({ installationId, hour, [result]: 1 })
    .onConflictDoUpdate({
      target: [jobCount.installationId, jobCount.hour],
      set: { [result]: sql`${jobCount[result]} + 1` },
    });
}

export const JOB_COUNT_RANGES = [1, 7, 30, 90] as const;

export type JobCountReport = {
  totals: Counts;
  /** Per hour with jobs, oldest first. The chart groups them into its bars. */
  hours: (Counts & { at: number })[];
  /** Per installation with jobs, most jobs first. */
  installations: (Counts & { installationId: number })[];
};

const zero = (): Counts => ({ success: 0, failed: 0, cancelled: 0 });
const jobs = (counts: Counts) => counts.success + counts.failed + counts.cancelled;

const sums = {
  success: sql<number>`sum(${jobCount.success})`,
  failed: sql<number>`sum(${jobCount.failed})`,
  cancelled: sql<number>`sum(${jobCount.cancelled})`,
};

/**
 * Jobs that finished over the last `days`: from the start of the hour a day ago, or else from UTC
 * midnight `days` ago, so the per-day breakdown covers exactly the chart's range. Installations in
 * `exclude` (our own, a handful) are left out, taking their hours out of the chart.
 */
export async function jobCountReport(
  db: Db,
  { days, exclude = [], now = Date.now() }: { days: number; exclude?: number[]; now?: number },
): Promise<JobCountReport> {
  const unit = days <= 1 ? HOUR_MS : DAY_MS;
  const since = new Date(Math.floor((now - days * DAY_MS) / unit) * unit);

  const kept = and(
    gte(jobCount.hour, since),
    exclude.length ? notInArray(jobCount.installationId, exclude) : undefined,
  );

  const [perHour, perInstallation] = await Promise.all([
    db
      .select({ hour: jobCount.hour, ...sums })
      .from(jobCount)
      .where(kept)
      .groupBy(jobCount.hour),
    db
      .select({ installationId: jobCount.installationId, ...sums })
      .from(jobCount)
      .where(kept)
      .groupBy(jobCount.installationId),
  ]);

  const totals = zero();

  const hours = perHour
    .map(({ hour, ...counts }) => {
      for (const result of RESULTS) totals[result] += counts[result];

      return { at: hour.getTime(), ...counts };
    })
    .filter((row) => jobs(row) > 0)
    .toSorted((a, b) => a.at - b.at);

  return {
    totals,
    hours,
    installations: perInstallation.toSorted((a, b) => jobs(b) - jobs(a)),
  };
}
