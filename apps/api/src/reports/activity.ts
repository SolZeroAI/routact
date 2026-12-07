import {
  ActivityEvent,
  type ActivityItem,
  type ActivityOptions,
  type ActivityPage,
  type ActivityQuery,
  type ActivityResult,
  type ActivityStarters,
  type DisconnectReason,
  type RouteWalk,
  type ActivityCursor,
  activityCursor,
  routedJobId,
  routedJobItemId,
} from "@kinhin-relay/activity";
import {
  type SQL,
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  like,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { type Db, schema } from "../db/index.ts";
import { inWorkspace as jobsInWorkspace } from "./job-sql.ts";
import { recordEvent } from "../ingest/activity-log.ts";
import { presentJob } from "../ingest/jobs.ts";
import { inWorkspace, recordMachineEvents } from "../machines/machines.ts";
import { pickKey, picksForJobs } from "../routing/route-decisions.ts";
import {
  githubIds,
  membersByGithubId,
  presentStarters,
  runStartersForJobs,
  type RunStarters,
} from "../ingest/job-starters.ts";

const table = schema.activityEvent;

/**
 * Logs a machine event in every workspace the machine is in, with the machine's current name.
 * Does nothing if the machine row is gone.
 */
export async function recordMachineEvent(
  db: Db,
  machineId: string,
  event:
    | {
        type: "machine.connected";
        data: { runnerVersion: string | null; cliVersion?: string | null };
      }
    | { type: "machine.disconnected"; data: { reason: DisconnectReason } },
) {
  const [machine] = await db
    .select({
      id: schema.machine.id,
      workspaceId: schema.machine.workspaceId,
      userId: schema.machine.userId,
      name: schema.machine.name,
    })
    .from(schema.machine)
    .where(eq(schema.machine.id, machineId))
    .limit(1);

  if (!machine) return;
  // recordEvent checks the assembled data against the type's schema.
  await recordMachineEvents(db, machine, {
    machineId,
    type: event.type,
    data: { machineName: machine.name, ...event.data },
  } as Parameters<typeof recordMachineEvents>[2]);
}

export const ACTIVITY_PAGE_SIZE = 50;

const eventMachine = alias(schema.machine, "event_machine");
const jobMachine = alias(schema.machine, "job_machine");

const job = schema.workflowJob;

/**
 * Logs `minutes.overage` once per account per billing cycle, when the billing poll first sees
 * GitHub bill Actions overage (#117). Later polls in the same cycle find it already logged.
 */
export async function recordOverage(
  db: Db,
  event: {
    workspaceId: string;
    installationId: number;
    account: string;
    cycleStart: Date;
    netAmount: number;
  },
) {
  const cycleStart = event.cycleStart.toISOString();

  const [logged] = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.workspaceId, event.workspaceId),
        eq(table.type, "minutes.overage"),
        sql`${dataField("$.installationId")} = ${event.installationId}`,
        eq(dataField("$.cycleStart"), cycleStart),
      ),
    )
    .limit(1);

  if (logged) return false;
  await recordEvent(db, {
    type: "minutes.overage",
    workspaceId: event.workspaceId,
    data: {
      account: event.account,
      installationId: event.installationId,
      cycleStart,
      netAmount: event.netAmount,
    },
  });

  return true;
}

const dataField = (path: string) => sql<string>`json_extract(${table.data}, ${path})`;

const isCheck = (conclusion: "success" | "failure") =>
  and(eq(table.type, "check.completed"), eq(dataField("$.conclusion"), conclusion));

// Each result as a condition on a job, and on an event (its job left-joined, so null for others).
const JOB_RESULTS: Record<ActivityResult, SQL | undefined> = {
  passed: eq(job.conclusion, "success"),
  failed: inArray(job.conclusion, ["failure", "timed_out"]),
  cancelled: eq(job.conclusion, "cancelled"),
  skipped: eq(job.conclusion, "skipped"),
  running: and(isNotNull(job.id), isNull(job.conclusion)),
};

const RESULTS: Record<ActivityResult, SQL | undefined> = {
  ...JOB_RESULTS,
  passed: or(JOB_RESULTS.passed, isCheck("success")),
  failed: or(JOB_RESULTS.failed, isCheck("failure"), eq(table.type, "job.unroutable")),
};

/**
 * The workspace's Activity log, newest first: its logged events, and the jobs Kinhin Relay routed
 * (stored workflow_job rows that aren't picks), read from their own rows rather than logged as
 * events. `before` is the nextBefore of a previous page; the rest narrow it (see ActivityQuery).
 */
export async function listActivity(
  db: Db,
  workspaceId: string,
  {
    before,
    filter,
    since,
    repository,
    result,
    machine,
  }: ActivityQuery & { before?: ActivityCursor } = {},
): Promise<ActivityPage> {
  const limit = ACTIVITY_PAGE_SIZE + 1;

  // Older than the cursor: an earlier time, or the same time and a lower id (times are stored as
  // ms since the epoch). A row value, so the workspace and installation indexes can seek to it.
  const olderEvent =
    before && sql`(${table.occurredAt}, ${table.id}) < (${before.at}, ${before.id})`;

  // Routed jobs sort below every event at the same time, so after an event's cursor every job at
  // that time is older.
  const olderJob =
    before &&
    (before.id >= 0
      ? sql`${job.githubCreatedAt} <= ${before.at}`
      : sql`(${job.githubCreatedAt}, ${job.id}) < (${before.at}, ${routedJobId(before.id)})`);

  const [events, routed] = await Promise.all([
    db
      .select({
        event: table,
        actorName: schema.user.name,
        eventMachineName: eventMachine.name,
        job,
        jobMachineName: jobMachine.name,
        private: schema.githubRepository.private,
      })
      .from(table)
      .leftJoin(schema.user, eq(schema.user.id, table.actorUserId))
      .leftJoin(eventMachine, eq(eventMachine.id, table.machineId))
      .leftJoin(job, eq(job.id, table.jobId))
      .leftJoin(jobMachine, eq(jobMachine.id, job.machineId))
      .leftJoin(schema.githubRepository, eq(schema.githubRepository.id, job.repositoryId))
      .where(
        and(
          eq(table.workspaceId, workspaceId),
          // Logged until routed jobs were read from their own rows; those rows stand in for them.
          ne(table.type, "job.routed"),
          olderEvent,
          filter === undefined ? undefined : like(table.type, `${filter}.%`),
          since === undefined ? undefined : gte(table.occurredAt, new Date(since)),
          repository === undefined
            ? undefined
            : or(
                eq(job.repositoryFullName, repository),
                and(isNull(table.jobId), eq(dataField("$.repository"), repository)),
              ),
          result === undefined ? undefined : RESULTS[result],
          machine === undefined
            ? undefined
            : or(eq(table.machineId, machine), eq(job.machineId, machine)),
        ),
      )
      .orderBy(desc(table.occurredAt), desc(table.id))
      .limit(limit),
    filter !== undefined && filter !== "job"
      ? []
      : db
          .select({
            job,
            jobMachineName: jobMachine.name,
            private: schema.githubRepository.private,
          })
          .from(job)
          .leftJoin(jobMachine, eq(jobMachine.id, job.machineId))
          .leftJoin(schema.githubRepository, eq(schema.githubRepository.id, job.repositoryId))
          .where(
            and(
              jobsInWorkspace(workspaceId, job.installationId),
              eq(job.kind, "job"),
              olderJob,
              since === undefined ? undefined : gte(job.githubCreatedAt, new Date(since)),
              repository === undefined ? undefined : eq(job.repositoryFullName, repository),
              result === undefined ? undefined : JOB_RESULTS[result],
              machine === undefined ? undefined : eq(job.machineId, machine),
            ),
          )
          .orderBy(desc(job.githubCreatedAt), desc(job.id))
          .limit(limit),
  ]);

  const rows: Row[] = [
    ...events,
    ...routed.map((row) => ({
      event: {
        id: routedJobItemId(row.job.id),
        type: "job.routed",
        data: {},
        occurredAt: row.job.githubCreatedAt,
        actorUserId: null,
        machineId: null,
      },
      actorName: null,
      eventMachineName: null,
      ...row,
    })),
  ]
    .sort(
      (a, b) =>
        b.event.occurredAt.getTime() - a.event.occurredAt.getTime() || b.event.id - a.event.id,
    )
    .slice(0, limit);

  const page = rows.slice(0, ACTIVITY_PAGE_SIZE);
  const jobs = page.flatMap((row) => (row.job ? [row.job] : []));
  const picks = await picksForJobs(db, jobs);
  const starters = await runStartersForJobs(db, jobs, picks, pickKey);
  // A relay that couldn't route keeps its starters on its own entry.
  const unroutableStarters = new Map<number, RunStarters>();

  for (const row of page) {
    if (row.event.type !== "job.unroutable") continue;

    const data = row.event.data as {
      startedBy?: RunStarters["startedBy"];
      triggeredBy?: RunStarters["triggeredBy"];
    };

    unroutableStarters.set(row.event.id, {
      startedBy: data.startedBy ?? null,
      triggeredBy: data.triggeredBy ?? null,
    });
  }

  const members = await membersByGithubId(
    db,
    workspaceId,
    githubIds([...starters.values(), ...unroutableStarters.values()]),
  );

  const items = page.flatMap((row) => {
    const key = row.job ? pickKey(row.job) : null;

    const item = presentEvent(
      row,
      key ? (picks.get(key)?.walk ?? null) : null,
      presentStarters(key ? starters.get(key) : unroutableStarters.get(row.event.id), members),
    );

    return item ? [item] : [];
  });

  const last = page.at(-1);

  return {
    items: await foldJobsNotRun(db, workspaceId, items),
    nextBefore:
      rows.length > ACTIVITY_PAGE_SIZE && last
        ? activityCursor({ id: last.event.id, occurredAt: last.event.occurredAt.toISOString() })
        : null,
  };
}

/** What the Activity page's repo and machine filters can choose from. */
export async function activityOptions(db: Db, workspaceId: string): Promise<ActivityOptions> {
  const repo = schema.githubRepository;
  const workspace = schema.workspace;

  const [repositories, machines] = await Promise.all([
    db
      .select({ name: repo.fullName })
      .from(repo)
      .innerJoin(workspace, eq(workspace.installationId, repo.installationId))
      .where(and(eq(workspace.id, workspaceId), isNull(repo.removedAt)))
      .orderBy(repo.fullName),
    db
      .select({ id: schema.machine.id, name: schema.machine.name })
      .from(schema.machine)
      // The same machines the Runners page lists. Each enrollment is its own row, so a laptop
      // enrolled, revoked and enrolled again leaves a revoked row per round, and an approved code
      // the CLI never claimed leaves one with no os. Neither belongs in the picker.
      .where(
        and(
          inWorkspace(db, workspaceId),
          isNotNull(schema.machine.os),
          isNull(schema.machine.revokedAt),
        ),
      )
      .orderBy(schema.machine.name),
  ]);

  return { repositories: repositories.map((row) => row.name), machines };
}

type WorkflowJob = typeof schema.workflowJob.$inferSelect;

const runKey = (repository: string, runId: number, runAttempt: number) =>
  `${repository}:${runId}:${runAttempt}`;

// A job GitHub never sent anywhere: no labels (its `runs-on` was never worked out, because a job it
// needs failed) and no machine. A relay that couldn't route leaves its dependents like this.
function neverRouted(job: Pick<WorkflowJob, "labels" | "machineId" | "conclusion">) {
  return job.conclusion === "skipped" && job.labels.length === 0 && !job.machineId;
}

/**
 * Shows a run that couldn't route as one entry: each `job.unroutable` gets the names of the jobs
 * that needed its relay (`jobsNotRun`), and those jobs' own rows are dropped, wherever the relay's
 * entry sits in the log. A never-routed job whose run has no such entry (logged before relays
 * failed fast) keeps its row.
 */
async function foldJobsNotRun(
  db: Db,
  workspaceId: string,
  items: ActivityItem[],
): Promise<ActivityItem[]> {
  const relays = items.flatMap((item) => (item.type === "job.unroutable" ? [item] : []));

  const orphans = items.flatMap((item) =>
    item.job && neverRouted(rawJob(item.job)) ? [item.job] : [],
  );

  if (relays.length === 0 && orphans.length === 0) return items;

  // The never-routed jobs of every unroutable run on this page.
  const notRun = new Map<string, string[]>();
  const relayRuns = [...new Set(relays.map((item) => item.data.runId))];

  if (relayRuns.length) {
    const jobs = await db
      .select({
        name: job.name,
        repository: job.repositoryFullName,
        runId: job.runId,
        runAttempt: job.runAttempt,
        labels: job.labels,
        machineId: job.machineId,
        conclusion: job.conclusion,
      })
      .from(job)
      .innerJoin(schema.workspace, eq(schema.workspace.installationId, job.installationId))
      .where(
        and(
          eq(schema.workspace.id, workspaceId),
          inArray(job.runId, relayRuns),
          eq(job.kind, "job"),
        ),
      )
      .orderBy(asc(job.githubCreatedAt), asc(job.id));

    for (const row of jobs) {
      if (!neverRouted(row)) continue;
      const key = runKey(row.repository, row.runId, row.runAttempt);
      notRun.set(key, [...(notRun.get(key) ?? []), row.name]);
    }
  }

  // The runs, on this page or not, whose relay logged that it couldn't route.
  const unroutable = new Set<string>();
  const orphanRuns = [...new Set(orphans.map((job) => job.runId))];

  if (orphanRuns.length) {
    const events = await db
      .select({ data: table.data })
      .from(table)
      .where(
        and(
          eq(table.workspaceId, workspaceId),
          eq(table.type, "job.unroutable"),
          inArray(dataField("$.runId"), orphanRuns),
        ),
      );

    for (const { data } of events) {
      const { repository, runId, runAttempt } = data as {
        repository: string;
        runId: number;
        runAttempt: number;
      };

      unroutable.add(runKey(repository, runId, runAttempt));
    }
  }

  return items.flatMap<ActivityItem>((item) => {
    if (item.type === "job.unroutable") {
      const { repository, runId, runAttempt } = item.data;

      return [{ ...item, jobsNotRun: notRun.get(runKey(repository, runId, runAttempt)) ?? [] }];
    }

    const job = item.job;

    if (
      job &&
      neverRouted(rawJob(job)) &&
      unroutable.has(runKey(job.repository, job.runId, job.runAttempt))
    )
      return [];

    return [item];
  });
}

// The fields neverRouted reads, from a job as the log presents it.
function rawJob(job: NonNullable<ActivityItem["job"]>) {
  return {
    conclusion: job.conclusion,
    labels: job.runner.type !== "machine" && job.runner.label ? [job.runner.label] : [],
    machineId: job.runner.type === "machine" ? "machine" : null,
  };
}

type Row = {
  event: Pick<
    typeof table.$inferSelect,
    "id" | "type" | "data" | "occurredAt" | "actorUserId" | "machineId"
  >;
  actorName: string | null;
  eventMachineName: string | null;
  job: typeof schema.workflowJob.$inferSelect | null;
  jobMachineName: string | null;
  private: boolean | null;
};

// Null for a row whose type or data no longer parses (a type that was since removed), so one bad
// row never breaks the page.
function presentEvent(
  row: Row,
  walk: RouteWalk | null,
  starters: ActivityStarters,
): ActivityItem | null {
  const parsed = ActivityEvent.safeParse({ type: row.event.type, data: row.event.data });

  if (!parsed.success) return null;
  const event = parsed.data;
  const snapshot = "machineName" in event.data ? event.data.machineName : null;

  return {
    ...event,
    id: row.event.id,
    occurredAt: row.event.occurredAt.toISOString(),
    actor:
      row.event.actorUserId && row.actorName
        ? { id: row.event.actorUserId, name: row.actorName }
        : null,
    machine:
      snapshot === null
        ? null
        : { id: row.event.machineId, name: row.eventMachineName ?? snapshot },
    job: row.job ? presentJob(row.job, row.private, row.jobMachineName, walk, starters) : null,
    ...(event.type === "job.unroutable" ? { starters } : {}),
  };
}
