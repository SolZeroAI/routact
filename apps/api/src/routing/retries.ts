// Automatic retries of jobs whose runner failed them (phase 1 of #448), and, with the
// retry_decision AI feature on, of jobs the model is sure were flaky (decideWithAi).
//
// When a run that Kinhin Relay routed finishes as failed, each of its routed jobs that failed is
// checked for a runner failure: the runner never got the job's steps going, the connected machine
// went offline mid-job, or GitHub reports it lost the runner. A failing step never counts. If one
// did and the workspace (or the repo's kinhin-relay.yml) turned retries on, the run's relay job is
// re-run through GitHub's API. That re-runs the failed job with it, and the relay picks again, so
// the retry can go to the same runner or another one (RetryRunner).
//
// GitHub refuses any re-run while a job of the run is still going, which is why this waits for
// the `workflow_run` `completed` event rather than the job's own.
//
// "Re-run failed jobs" reuses the relay's earlier pick, so a job sent to a runner added from GitHub
// goes straight back to it. When that runner failed it in setup and the Router skips it (its disk
// is full, or its jobs keep failing setup), the relay is re-run so the job picks again, with
// retries on or off (rerunOffSkippedRunner).

import { recordEvent } from "../ingest/activity-log.ts";
import { DAY_MS } from "../time.ts";
import { type GithubActor, type RetryKind } from "@kinhin-relay/activity";
import {
  readRetrySettings,
  type RetryRunner,
  type RetrySettings,
} from "@kinhin-relay/runner-order";
import { ranSteps, type WebhookMessage } from "@kinhin-relay/github-webhooks";
import { and, count, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { failureCauseOf } from "../ai/failure-cause.ts";
import { aiAccess } from "../ai/settings.ts";
import { attemptJobs, jobAnnotations, rerunJob } from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { failureDetails } from "../reports/job-failures.ts";
import { loadRepoConfig } from "../checks/repo-config.ts";
import { actor } from "./route-decisions.ts";
import { routeIdFromLabels } from "./routing.ts";
import { routingLabelFromLabels } from "../github/github-runners.ts";
import { diskFull } from "./machine-health.ts";
import { strandedJob } from "./stranded-jobs.ts";
import { failedStep } from "../ingest/job-timings.ts";
import { errorMessage } from "../errors.ts";
import { log } from "../log.ts";

type WorkflowRunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

const table = schema.jobRetry;

// A workspace retries at most this many runs a day, however its settings read, so a broken
// provider can't turn every failure into a second bill.
const DAILY_RETRY_CAP = 100;

// A machine that went offline this soon after its job ended still counts as having dropped it:
// GitHub can mark the job failed before the socket's close reaches us.
const DISCONNECT_SLACK_MS = 2 * 60_000;

// Failed jobs the model is asked about per run: each costs GitHub a log and an annotations read.
const AI_JOBS = 3;

// A run is re-run off a skipped runner this many times at most when retries are off.
const SKIPPED_RUNNER_MAX = 2;

// What GitHub writes on a job whose runner went away mid-job.
const LOST_RUNNER = [/lost communication with the server/i, /received a shutdown signal/i];

/** A routed job that failed, with what's needed to judge whether its runner failed it. */
export interface FailedJob {
  id: number;
  name: string;
  ranSteps: boolean | null;
  // "3. Run tests", or null when no step failed.
  failedStep: string | null;
  machineId: string | null;
  // The job ran on a runner added from GitHub, by its `rr-runner-` label.
  added?: boolean;
  startedAt: Date | null;
  completedAt: Date | null;
}

/**
 * Why a job's runner failed it, from what Kinhin Relay already knows, or null when that can't say:
 * the job ended in GitHub's setup (`runner_start`), or the machine running it went offline while it
 * ran (`machine_lost`). `disconnectedAt` lists the job's machine's disconnects.
 */
export function classifyFailure(job: FailedJob, disconnectedAt: Date[]): RetryKind | null {
  if (job.ranSteps === false) return "runner_start";

  if (job.machineId && job.startedAt) {
    const from = job.startedAt.getTime();
    const to = (job.completedAt?.getTime() ?? from) + DISCONNECT_SLACK_MS;

    if (disconnectedAt.some((at) => at.getTime() >= from && at.getTime() <= to))
      return "machine_lost";
  }

  return null;
}

/** Whether GitHub's annotations on a job say its runner went away. */
export const lostRunner = (messages: string[]) =>
  messages.some((message) => LOST_RUNNER.some((pattern) => pattern.test(message)));

/**
 * The settings that apply to a repo: its kinhin-relay.yml `retry:` when it has one, else the
 * workspace's.
 */
export function effectiveSettings(
  workspace: RetrySettings,
  repo: Partial<RetrySettings> | false | null,
): RetrySettings {
  if (repo === false) return { ...workspace, enabled: false };

  if (!repo) return workspace;

  return { ...workspace, enabled: true, ...repo };
}

/**
 * On a routed run's `completed` webhook: retries its first routed job whose runner failed it, when
 * retries are on for the repo and the run is under its cap. Writes the retry record before asking
 * GitHub, so a redelivered webhook never retries twice.
 */
export async function retryFailedRun(env: Env, message: WorkflowRunMessage): Promise<void> {
  const { run, repository, installationId } = message;

  if (message.action !== "completed" || run.conclusion !== "failure" || !installationId) return;
  const db = createDb(env.DB);

  const [[workspace], routed] = await Promise.all([
    db
      .select({
        id: schema.workspace.id,
        retrySettings: schema.workspace.retrySettings,
        skipUnhealthy: schema.workspace.skipUnhealthyRunners,
      })
      .from(schema.workspace)
      .where(eq(schema.workspace.installationId, installationId))
      .limit(1),
    routedRun(db, repository.id, run.id, run.runAttempt),
  ]);

  if (!workspace || !routed) return;
  const ids = { repo: repository.fullName, runId: run.id, runAttempt: run.runAttempt };

  // Retries can be on for the repo even when the workspace leaves them off, so read its file.
  const token = await appInstallationToken(env, installationId);
  const config = await loadRepoConfig(token, repository.fullName);

  const settings = effectiveSettings(
    readRetrySettings(workspace.retrySettings),
    config.kind === "config" ? config.retry : null,
  );

  // A re-run that reused an earlier attempt's relay: its jobs skipped the pick.
  const bypassed = routed.relay.runAttempt < run.runAttempt && workspace.skipUnhealthy !== false;

  if (!settings.enabled && !bypassed) return;

  const jobs = await failedRoutedJobs(
    db,
    token,
    repository.fullName,
    run.id,
    run.runAttempt,
    routed.label,
  );

  const annotations = annotationsOf(token, repository.fullName, jobs);

  const skipped = bypassed
    ? await rerunOffSkippedRunner(env, workspace.id, jobs, await annotations)
    : null;

  const found =
    skipped ??
    (settings.enabled
      ? await decideWithAi(
          env,
          db,
          token,
          workspace.id,
          repository.fullName,
          jobs,
          await findRunnerFailure(db, workspace.id, jobs, annotations),
          ids,
        )
      : null);

  if (!found) return;
  // A full disk fails the retry too if it goes back to the same machine, and so does a runner
  // the Router skips.
  const runner = skipped || found.kind === "disk_full" ? "other" : settings.runner;
  const max = settings.enabled ? settings.max : SKIPPED_RUNNER_MAX;

  if (!(await underCaps(db, workspace.id, repository.id, run.id, max))) {
    log.info("retry.cap_reached", "retry skipped: cap reached", ids);

    return;
  }

  // A retry's own attempt is credited to the App: keep the starter of the attempt it retried.
  const triggeredBy =
    (await retryOf(db, repository.id, run.id, run.runAttempt))?.triggeredBy ?? run.triggeredBy;

  const [record] = await db
    .insert(table)
    .values({
      workspaceId: workspace.id,
      repositoryId: repository.id,
      runId: run.id,
      runAttempt: run.runAttempt,
      jobId: found.job.id,
      relayJobId: routed.relay.id,
      kind: found.kind,
      runner,
      failedStep: routed.step,
      failedMachineId: found.job.machineId,
      triggeredById: triggeredBy?.id ?? null,
      triggeredByLogin: triggeredBy?.login ?? null,
      status: "pending",
    })
    .onConflictDoNothing()
    .returning({ id: table.id });

  // Another delivery of this webhook already handled the attempt.
  if (!record) return;

  let error: string | null;

  try {
    error = await rerunJob(token, repository.fullName, routed.relay.id);
  } catch (caught) {
    error = errorMessage(caught);
  }

  await db
    .update(table)
    .set({ status: error ? "failed" : "requested", error })
    .where(eq(table.id, record.id));
  log.info("retry.requested", error ? "retry refused" : "retry requested", {
    ...ids,
    workspaceId: workspace.id,
    jobId: found.job.id,
    kind: found.kind,
    runner,
    result: error ? "refused" : "requested",
    error: error ?? undefined,
  });

  if (error) return;
  await recordEvent(db, {
    workspaceId: workspace.id,
    type: "job.retried",
    data: {
      repository: repository.fullName,
      runId: run.id,
      runAttempt: run.runAttempt,
      workflow: run.workflowName,
      job: found.job.name,
      kind: found.kind,
      runner,
      failedOn: await failedOn(db, found.job.machineId, routed.label),
    },
  });
}

/**
 * The relay job to re-run and where its pick sent the run's jobs. Null when there's nothing to
 * retry: no pick, or more than one (each would need its own retry).
 */
export async function routedRun(db: Db, repositoryId: number, runId: number, runAttempt: number) {
  const [relays, [decision]] = await Promise.all([
    db
      .select({ id: schema.workflowJob.id, runAttempt: schema.workflowJob.runAttempt })
      .from(schema.workflowJob)
      .where(
        and(
          eq(schema.workflowJob.repositoryId, repositoryId),
          eq(schema.workflowJob.runId, runId),
          eq(schema.workflowJob.kind, "pick"),
          lte(schema.workflowJob.runAttempt, runAttempt),
        ),
      ),
    db
      .select({ step: schema.routeDecision.step, runner: schema.routeDecision.runner })
      .from(schema.routeDecision)
      .where(
        and(
          eq(schema.routeDecision.repositoryId, repositoryId),
          eq(schema.routeDecision.runId, runId),
          lte(schema.routeDecision.runAttempt, runAttempt),
        ),
      )
      // A run with one relay has one decision per attempt; the id only breaks ties.
      .orderBy(desc(schema.routeDecision.runAttempt), schema.routeDecision.id)
      .limit(1),
  ]);

  // "Re-run failed jobs" reuses an earlier attempt's relay, so take the newest one at or before it.
  const newest = Math.max(...relays.map((job) => job.runAttempt));
  const latest = relays.filter((job) => job.runAttempt === newest);

  if (latest.length !== 1 || !decision?.runner) return null;

  return { relay: latest[0]!, step: decision.step, label: decision.runner };
}

/**
 * The attempt's failed jobs that the pick placed, read from GitHub: the run's `completed` webhook
 * can be handled before the failed job's own, so the jobs table may not have it yet. A job on a
 * machine's route carries its `rr-` label; the machine comes from the jobs table, which has it
 * since the job started.
 */
async function failedRoutedJobs(
  db: Db,
  token: string,
  repo: string,
  runId: number,
  runAttempt: number,
  label: string,
): Promise<FailedJob[]> {
  const failed = (await attemptJobs(token, repo, runId, runAttempt)).filter(
    (job) =>
      job.run_attempt === runAttempt &&
      job.conclusion === "failure" &&
      (job.labels.includes(label) || routeIdFromLabels(job.labels) !== null),
  );

  if (failed.length === 0) return [];
  const labels = new Map(failed.map((job) => [job.id, routingLabelFromLabels(job.labels)]));
  const addedLabels = [...new Set([...labels.values()].filter((label) => label !== null))];

  const [machines, added] = await Promise.all([
    db
      .select({ id: schema.workflowJob.id, machineId: schema.workflowJob.machineId })
      .from(schema.workflowJob)
      .where(
        inArray(
          schema.workflowJob.id,
          failed.map((job) => job.id),
        ),
      ),
    // A job a re-run sent straight to an added runner never claimed a route, so the jobs table
    // has no machine for it: the runner's label names it.
    addedLabels.length > 0
      ? db
          .select({ id: schema.machine.id, label: schema.machine.routingLabel })
          .from(schema.machine)
          .where(inArray(schema.machine.routingLabel, addedLabels))
      : [],
  ]);

  const date = (at: string | null) => (at ? new Date(at) : null);

  return failed.map((job) => {
    const label = labels.get(job.id);

    return {
      id: job.id,
      name: job.name,
      ranSteps: ranSteps(job.steps),
      failedStep: failedStep(job.steps),
      machineId:
        machines.find((row) => row.id === job.id)?.machineId ??
        added.find((row) => row.label === label)?.id ??
        null,
      ...(label ? { added: true } : {}),
      startedAt: date(job.started_at),
      completedAt: date(job.completed_at),
    };
  });
}

// GitHub's annotations on each job, asked for all at once; null where GitHub didn't answer.
function annotationsOf(token: string, repo: string, jobs: FailedJob[]) {
  return Promise.all(
    jobs.map((job) =>
      jobAnnotations(token, repo, job.id).catch((error: unknown) => {
        log.warn("retry.annotations_unavailable", "job annotations unavailable", {
          jobId: job.id,
          error,
        });

        return null;
      }),
    ),
  );
}

// The first job a re-run sent straight back to an added runner that failed it in setup and that
// the Router now skips. A full disk trips the runner on that one job, so it counts even if the
// Router hasn't heard of the job yet (the job's own webhook can come after the run's).
async function rerunOffSkippedRunner(
  env: Env,
  workspaceId: string,
  jobs: FailedJob[],
  annotations: (string[] | null)[],
): Promise<Found> {
  const added = jobs.filter((job) => job.added && job.machineId);
  const full = added.find((job) => diskFull(annotations[jobs.indexOf(job)] ?? []));

  if (full) return { job: full, kind: "disk_full" };
  const setup = added.filter((job) => job.ranSteps === false);

  if (setup.length === 0) return null;
  const unhealthy = await env.ROUTER.getByName(workspaceId).unhealthyMachines();
  const skipped = setup.find((job) => unhealthy[job.machineId!]);

  return skipped ? { job: skipped, kind: "runner_start" } : null;
}

// The first job whose runner failed it. A full disk comes first, since its retry must leave the
// machine (it fails jobs in any step), then what Kinhin Relay knows, then GitHub's other annotations.
async function findRunnerFailure(
  db: Db,
  workspaceId: string,
  jobs: FailedJob[],
  annotationsRead: Promise<(string[] | null)[]>,
) {
  // The disconnects of every machine the failed jobs ran on, from the first one's start.
  const machineIds = [...new Set(jobs.flatMap((job) => (job.machineId ? [job.machineId] : [])))];
  const starts = jobs.flatMap((job) => (job.machineId && job.startedAt ? [job.startedAt] : []));

  const [disconnects, annotations] = await Promise.all([
    starts.length > 0
      ? db
          .select({
            machineId: schema.activityEvent.machineId,
            at: schema.activityEvent.occurredAt,
          })
          .from(schema.activityEvent)
          .where(
            and(
              eq(schema.activityEvent.workspaceId, workspaceId),
              eq(schema.activityEvent.type, "machine.disconnected"),
              gte(schema.activityEvent.occurredAt, new Date(Math.min(...starts.map(Number)))),
              inArray(schema.activityEvent.machineId, machineIds),
            ),
          )
      : [],
    annotationsRead,
  ]);

  const full = annotations.findIndex((messages) => messages && diskFull(messages));

  if (full !== -1) return { job: jobs[full]!, kind: "disk_full" as const };

  for (const job of jobs) {
    const at = disconnects.flatMap((row) => (row.machineId === job.machineId ? [row.at] : []));
    const kind = classifyFailure(job, at);

    if (kind) return { job, kind };
  }

  // The first in order wins. A job ended because no machine could take it
  // (src/routing/stranded-jobs.ts) never started, like a runner that failed setup.
  const kinds = annotations.map((messages): RetryKind | null => {
    if (!messages) return null;

    if (strandedJob(messages)) return "runner_start";

    return lostRunner(messages) ? "runner_lost" : null;
  });

  const index = kinds.findIndex(Boolean);

  return index === -1 ? null : { job: jobs[index]!, kind: kinds[index]! };
}

type Found = { job: FailedJob; kind: RetryKind } | null;

/**
 * With the retry_decision AI feature on, the model's re-run verdict (src/ai/failure-cause.ts) has
 * a say. A runner that never started its job is still retried unless the model is sure a re-run
 * fails, since a bad action ref also fails in "Set up job". With no runner failure, the first job
 * the model is sure a re-run passes is retried as flaky. Off or unsure, the rules decide alone.
 * Each answer is logged.
 */
async function decideWithAi(
  env: Env,
  db: Db,
  token: string,
  workspaceId: string,
  repo: string,
  jobs: FailedJob[],
  found: Found,
  ids: object,
): Promise<Found> {
  if (found && found.kind !== "runner_start") return found;

  if (!(await aiAccess(db, workspaceId, "retry_decision"))) return found;

  const asked = found
    ? [found.job]
    : jobs.filter((job) => job.ranSteps !== false).slice(0, AI_JOBS);

  for (const job of asked) {
    const cause = await failureCauseOf(env, workspaceId, {
      name: job.name,
      failedStep: job.failedStep,
      runnerFailed: job.ranSteps === false,
      ...(await failureDetails(token, repo, job.id)),
    });

    const retry = found ? cause?.rerun !== "fails" : cause?.rerun === "passes";
    log.info("retry.decision", "retry decision", {
      ...ids,
      jobId: job.id,
      rule: found?.kind ?? null,
      cause,
      retry,
    });

    if (found) return retry ? found : null;

    if (retry) return { job, kind: "flaky" };
  }

  return null;
}

// Under the run's `max` retries and the workspace's daily cap.
async function underCaps(
  db: Db,
  workspaceId: string,
  repositoryId: number,
  runId: number,
  max: number,
) {
  const [[perRun], [perDay]] = await Promise.all([
    db
      .select({ n: count() })
      .from(table)
      .where(and(eq(table.repositoryId, repositoryId), eq(table.runId, runId))),
    db
      .select({ n: count() })
      .from(table)
      .where(
        and(
          eq(table.workspaceId, workspaceId),
          gte(table.createdAt, new Date(Date.now() - DAY_MS)),
        ),
      ),
  ]);

  return (perRun?.n ?? 0) < max && (perDay?.n ?? 0) < DAILY_RETRY_CAP;
}

// The machine's name, or the label the job failed on.
async function failedOn(db: Db, machineId: string | null, label: string) {
  if (!machineId) return label;

  const [machine] = await db
    .select({ name: schema.machine.name })
    .from(schema.machine)
    .where(eq(schema.machine.id, machineId))
    .limit(1);

  return machine?.name ?? null;
}

/** What a retry's pick needs: where the retry goes, where it failed, and who started it. */
export interface RetryPick {
  runner: RetryRunner;
  failedStep: string | null;
  failedMachineId: string | null;
  triggeredBy: GithubActor | null;
}

/**
 * The retry that started `runAttempt`, when Kinhin Relay asked GitHub for it: the record of the
 * attempt before. Null for any other attempt.
 */
export async function retryOf(
  db: Db,
  repositoryId: number,
  runId: number,
  runAttempt: number,
): Promise<RetryPick | null> {
  if (runAttempt <= 1) return null;

  const [row] = await db
    .select()
    .from(table)
    .where(
      and(
        eq(table.repositoryId, repositoryId),
        eq(table.runId, runId),
        eq(table.runAttempt, runAttempt - 1),
        eq(table.status, "requested"),
      ),
    )
    .limit(1);

  if (!row) return null;

  return {
    runner: row.runner,
    failedStep: row.failedStep,
    failedMachineId: row.failedMachineId,
    triggeredBy: actor(row.triggeredById, row.triggeredByLogin),
  };
}
