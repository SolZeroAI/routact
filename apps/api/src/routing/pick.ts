// What a pick runner (src/durable-objects/pick-runner.ts, src/effect/pick-runner.ts) does with the
// relay job it claimed: route it through the workspace's Router, or answer a native check, and say
// why when nothing can run it.
import { isAutoRelay, relayInputs } from "@kinhin-relay/runner-order";
import { autoPick, relayJobOf, touchPinnedJob } from "./auto-jobs.ts";
import type { Env } from "../env.ts";
import { runAttemptTriggeringActor, workflowJobStatus } from "../github/actions-api.ts";
import { createCheckRun } from "../github/repos-api.ts";
import { DEFAULT_RUNNER_GROUP_ID } from "../github/runners-api.ts";
import { fetchOneGroupAccess, groupBlocksRepo } from "../github/github-runners.ts";
import { blockedReason, pickAccessCheckRun } from "./pick-access.ts";
import type { ClaimedJob, RunnerClient } from "./runner-protocol.ts";
import { eq } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import { recordPick, type PickRecord } from "./route-decisions.ts";
import { evaluationRunner } from "../reports/evaluations.ts";
import { findInstallationAndWorkspace } from "../github/installations.ts";
import { findRepo } from "../github/repositories.ts";
import { retryOf } from "./retries.ts";
import { startedJobStatus } from "../ingest/jobs.ts";
import {
  type JobContext,
  jobContext,
  NO_RUNNER,
  noRunnerPage,
  type RouteDecision,
  sameLogin,
  type SkippedStep,
} from "./routing.ts";
import {
  type FixLink,
  jobStepLogs,
  noRunnerLogs,
  type StepLog,
  uploadJobLogs,
} from "../reports/job-logs.ts";
import { jobSteps, nativeFreeCheck, nativeVerdict } from "../checks/native-checks.ts";
import { recordRepoCheck } from "../checks/free-checks.ts";
import { dashboardUrl } from "../email.ts";
import {
  clearNoRouteChecks,
  hadUnroutableAttempt,
  noRouteCheckRun,
  type RunAttempt,
  routeCheckTarget,
} from "./route-check.ts";
import { log } from "../log.ts";

export interface PickWork {
  jobId: number;
  installationId: number;
  // owner/repo. An org install's runner registers in the owner org; a personal install's
  // registers on this repo (see runnerScope).
  repo: string;
  // When GitHub queued the job (epoch ms), so each pick can say how long the relay has waited.
  // Missing on work stored before this field existed.
  queuedAt?: number;
  // The job's workspace, whose Router holds the installation token every pick reuses. Missing on
  // work stored before this field existed.
  workspaceId?: string;
}

/**
 * The step a pick runner was on when it failed, for grouping failures in Grafana without matching
 * on error text: an installation token, the replacement's status check, registering the JIT
 * runner, the runner version lookup, opening the session, waiting for a job, claiming it, or
 * answering it (route or native check).
 */
export type PickStage =
  | "token"
  | "status"
  | "register"
  | "runner_version"
  | "session"
  | "wait"
  | "claim"
  | "answer";

/** What the sweep's rescue found: a runner started, one already active, or no attempts left. */
export type RescueResult = "rescued" | "active" | "exhausted";

/** The job's status: from its webhooks once they say it started, else from GitHub. */
export async function pickJobStatus(env: Env, token: string, work: PickWork) {
  return (
    (await startedJobStatus(createDb(env.DB), work.jobId)) ??
    workflowJobStatus(token, work.repo, work.jobId)
  );
}

/**
 * Answers the job a pick runner claimed. A native check (src/checks/native-checks.ts) runs here and
 * the job completes as passed or failed; anything else gets the Router's runner as its `runner`
 * output, or fails with the reason there is none. Returns what happened, for the pick's log line.
 */
export async function answerClaimedJob(
  env: Env,
  waitUntil: (promise: Promise<unknown>) => void,
  work: PickWork,
  token: string,
  client: RunnerClient,
  job: ClaimedJob,
): Promise<Record<string, unknown>> {
  let outcome: Record<string, unknown> = {};
  const startedAt = new Date();
  let lintLog: Record<string, unknown> | undefined;
  // What each step logged, for the job's step logs.
  let stepLines: string[] = [];
  const reports: { ok: boolean; lines: string[] }[] = [];

  const native = await nativeVerdict(job.message.steps, job.message.contextData, {
    // A lint step runs in its own LintRunner, one per job.
    // It reads the commit with the job's own token, which is passed along and never stored.
    lint: async (target, tools, paths) => {
      const {
        result,
        log: lint,
        lines,
      } = await env.LINT_RUNNER.getByName(`job:${work.jobId}`).lintJob(
        target,
        tools,
        paths,
        job.githubToken,
      );

      lintLog = lint;
      stepLines = lines ?? [];

      return result;
    },
    report: (step, result) => {
      reports[step] = {
        ok: result.ok,
        lines: [...stepLines, result.ok ? "Passed." : `##[error]${result.reason}`],
      };
      stepLines = [];
    },
  });

  if (native) {
    // A native check: answer it here instead of routing it. Nothing runs on a VM.
    const { result } = native;

    // The steps and their logs go up before the job completes, while its token still works.
    // A job without them is still answered, so a failure here is only logged.
    const logs = await sendJobLogs(
      job,
      jobStepLogs(jobSteps(job.message.steps), reports, result.ok ? undefined : result.reason),
      startedAt,
    );

    await client.complete(job, result.ok ? "succeeded" : "failed", {
      error: result.ok ? undefined : result.reason,
      annotations: result.annotations,
    });
    outcome = {
      result: result.ok ? "check_passed" : "check_failed",
      checks: native.checks,
      reason: result.ok ? undefined : result.reason,
      lint: lintLog,
      logs,
    };
    // For the Usage and Activity savings: the job never took an Actions runner. The job is
    // already answered, so a failure here only loses the count.
    const saving = nativeFreeCheck(native.checks, result.ok, job.message.contextData);

    if (saving)
      await recordRepoCheck(createDb(env.DB), saving.repository, saving.check).catch((error) =>
        log.error("pick.check_saving_not_recorded", "native check saving not recorded", {
          jobId: work.jobId,
          error,
        }),
      );
  } else {
    const { record, ...pick } = await pickRunner(
      env,
      token,
      work.installationId,
      job.message.contextData,
      job.message.jobDisplayName,
    );

    // Fail fast without a runner: the job that needs the relay doesn't start. Its log and the
    // run's summary say why, since no step of its own ran to print anything.
    let fix: FixLink | undefined;
    let logs: string | undefined;

    if (pick.runner === null) {
      fix = fixPage(env, "skipped" in pick ? pick.skipped : []);
      const steps = noRunnerLogs(jobSteps(job.message.steps), pick.reason, fix);
      logs = await sendJobLogs(job, steps, startedAt);
    }

    await client.complete(
      job,
      pick.runner ? "succeeded" : "failed",
      pick.runner ? { outputs: { runner: pick.runner } } : { error: pick.reason },
    );
    outcome = {
      result: pick.runner ? "routed" : "no_runner",
      ...pick,
      logs,
    };
    // The pull request's checks list says why too, and a re-run that routes clears it. It runs
    // after the pick is done, and a failure only loses the check.
    const target = routeCheckTarget(job.message.contextData);

    if (target)
      waitUntil(
        updateRouteCheck(env, token, target, pick.runner === null ? pick : null, {
          fix,
          repositoryId: record?.repositoryId ?? null,
        }).catch((error) => logCleanupError("route check", work, error)),
      );

    // For the Activity page. The relay is already answered, so a failure here only loses the
    // explanation.
    if (record)
      await recordPick(createDb(env.DB), {
        ...record,
        jobName: job.message.jobDisplayName || null,
        pickJobId: job.message.jobId || null,
      }).catch((error) =>
        log.error("pick.not_recorded", "pick not recorded", {
          jobId: work.jobId,
          error,
        }),
      );
  }

  return outcome;
}

// How long the relay has been queued on GitHub, for time-to-claim and stuck-relay panels.
export function queuedFor(work: PickWork) {
  return work.queuedAt ? { queuedForMs: Math.max(0, Date.now() - work.queuedAt) } : {};
}

export function logCleanupError(step: string, work: PickWork, error: unknown) {
  log.warn("pick.cleanup_failed", "pick cleanup failed", {
    step,
    jobId: work.jobId,
    repo: work.repo,
    error,
  });
}

type PickInfo = Omit<PickRecord, "jobName" | "pickJobId">;

// Where the claimed pick job's run goes. Only a repo of a workspace's installation reaches the
// workspace's Router, which walks the runner order. Anything we can't place gets no runner and a
// reason, and the relay fails. `record` is what the Activity page keeps (no workspace, no record).
async function pickRunner(
  env: Env,
  token: string,
  installationId: number,
  contextData: unknown,
  jobDisplayName?: string | null,
) {
  const parsed = jobContext(contextData);

  if (!parsed)
    return {
      runner: null,
      reason: `${NO_RUNNER}: Kinhin Relay couldn't read this job's repository and run.`,
    };
  const db = createDb(env.DB);

  // The GitHub lookup and the installation read don't depend on each other.
  let [context, { installation, workspaceId }] = await Promise.all([
    resolveTriggeredBy(token, parsed),
    findInstallationAndWorkspace(db, installationId),
  ]);

  if (!installation || !workspaceId)
    return {
      runner: null,
      reason: `${NO_RUNNER}: Kinhin Relay hasn't set up a workspace for this GitHub App installation yet.`,
      repo: context.repo,
    };

  // A suspended installation keeps its workspace but takes no jobs.
  if (installation.suspendedAt)
    return {
      runner: null,
      reason: `${NO_RUNNER}: this GitHub App installation is suspended.`,
      repo: context.repo,
    };
  const repo = await findRepo(db, installationId, context.repo);

  if (!repo) {
    const reason = `${NO_RUNNER}: Kinhin Relay doesn't have access to ${context.repo}.`;

    return {
      runner: null,
      reason,
      repo: context.repo,
      record: {
        workspaceId,
        repositoryId: null,
        context,
        decision: null,
        reason,
      } satisfies PickInfo,
    };
  }

  // An evaluation's run (src/reports/evaluations.ts) goes to the evaluated provider, whatever the runner
  // order says. It keeps no route decision, so it stays out of the Router's numbers and retries.
  const evaluation = await evaluationRunner(db, repo.id, context);

  if (evaluation) {
    log.info("pick.evaluation", "evaluation pick", {
      evaluationId: evaluation.evaluationId,
      repo: context.repo,
      runId: context.runId,
      runAttempt: context.runAttempt,
      label: evaluation.label,
    });

    return {
      runner: evaluation.label,
      step: evaluation.provider,
      skipped: [],
      notInOrder: [],
      repo: context.repo,
      runId: context.runId,
      runAttempt: context.runAttempt,
      private: repo.private,
      ...relayInputs(context),
    };
  }

  // An automatic retry's attempt is credited to the App, so it keeps the starter of the attempt it
  // retried, for Activity and for whose machines go first. "Only me" machines take it either way:
  // it's a re-run of a run their owner started.
  const retry = await retryOf(db, repo.id, context.runId, context.runAttempt);

  if (retry) context = { ...context, triggeredBy: retry.triggeredBy };

  // An auto relay's `auto` inputs become labels of the job's size, so the walk shows what it got.
  const auto = isAutoRelay(context, context.shape)
    ? await autoPick(db, {
        workspaceId,
        repositoryId: repo.id,
        context,
        relayJob: relayJobOf(jobDisplayName),
        private: repo.private,
      })
    : null;

  if (auto) context = { ...context, ...auto.inputs };

  // A relay that names labels runs on them; its row only lists it on the Router page as pinned.
  // Written alongside the route, and a failed write never fails the pick.
  const pinned = auto
    ? null
    : touchPinnedJob(db, {
        workspaceId,
        repositoryId: repo.id,
        context,
        relayJob: relayJobOf(jobDisplayName),
        inputs: relayInputs(context),
      }).catch((error: unknown) =>
        log.warn("pick.pinned_job", "couldn't list a pinned job", {
          repo: context.repo,
          error: String(error),
        }),
      );

  const decision: RouteDecision = await env.ROUTER.getByName(workspaceId).route({
    workspaceId,
    installationId,
    repositoryId: repo.id,
    repo: context.repo,
    runId: context.runId,
    ...relayInputs(context),
    private: repo.private,
    startedBy: context.startedBy,
    triggeredBy: context.triggeredBy,
    runAttempt: context.runAttempt,
    retry,
    size: auto?.size,
    first: auto?.first,
    platform: auto?.platform,
    cpus: context.shape?.cpus,
  });

  await pinned;

  return {
    ...decision,
    repo: context.repo,
    runId: context.runId,
    runAttempt: context.runAttempt,
    private: repo.private,
    ...relayInputs(context),
    record: {
      workspaceId,
      repositoryId: repo.id,
      context,
      decision,
      reason: decision.runner === null ? decision.reason : null,
    } satisfies PickInfo,
  };
}

/**
 * Fills in the id of a re-runner who isn't the run's actor: the `github` context names them only by
 * login. Costs one GitHub call, only on those re-runs. On a failure the id stays null, so the
 * attempt matches no member.
 */
async function resolveTriggeredBy(token: string, context: JobContext): Promise<JobContext> {
  const { triggeredBy } = context;

  if (!triggeredBy || triggeredBy.id !== null) return context;

  try {
    const actor = await runAttemptTriggeringActor(
      token,
      context.repo,
      context.runId,
      context.runAttempt,
    );

    if (actor && sameLogin(actor.login, triggeredBy.login))
      return { ...context, triggeredBy: actor };
  } catch (error) {
    log.warn("pick.actor_not_found", "pick triggering actor not found", {
      repo: context.repo,
      runId: context.runId,
      runAttempt: context.runAttempt,
      error,
    });
  }

  return context;
}

/** Stops the fallback to the org when its runner group would never deliver the job. */
export class PickBlocked extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/**
 * Why the org's Default runner group won't deliver this job to a pick runner, or null when it will.
 * A repo Kinhin Relay hasn't recorded is left to the claimed job's own checks.
 */
async function blockedByRunnerGroup(env: Env, token: string, work: PickWork) {
  const [repo, access] = await Promise.all([
    findRepo(createDb(env.DB), work.installationId, work.repo),
    fetchOneGroupAccess(token, work.repo.split("/")[0], DEFAULT_RUNNER_GROUP_ID),
  ]);

  const block = repo && groupBlocksRepo(access, repo);

  return block ? blockedReason(block, access, work.repo) : null;
}

/**
 * Before a first pick runner falls back to the org: throws PickBlocked when the org's Default
 * runner group would never deliver the job. A failed check is only logged, and the fallback goes
 * ahead.
 */
export async function refuseBlockedFallback(
  env: Env,
  token: string,
  work: PickWork,
  attempt: number,
) {
  if (attempt !== 1) return;

  const blocked = await blockedByRunnerGroup(env, token, work).catch((error) => {
    logCleanupError("check runner group", work, error);

    return null;
  });

  if (blocked) throw new PickBlocked(blocked);
}

/**
 * Puts a blocked relay's reason where people look: the Activity page (as a run that couldn't run)
 * and a failed check run on the commit. Either can fail without the other; both are only logged.
 */
export async function reportBlocked(env: Env, token: string, work: PickWork, reason: string) {
  const db = createDb(env.DB);

  const [row] = await db
    .select({
      runId: schema.workflowJob.runId,
      runAttempt: schema.workflowJob.runAttempt,
      workflow: schema.workflowJob.workflowName,
      name: schema.workflowJob.name,
      headSha: schema.workflowJob.headSha,
      workspaceId: schema.workspace.id,
    })
    .from(schema.workflowJob)
    .innerJoin(
      schema.workspace,
      eq(schema.workspace.installationId, schema.workflowJob.installationId),
    )
    .where(eq(schema.workflowJob.id, work.jobId))
    .limit(1);

  if (!row) return;
  const runUrl = `https://github.com/${work.repo}/actions/runs/${row.runId}`;
  await Promise.all([
    row.workspaceId &&
      recordPick(db, {
        workspaceId: row.workspaceId,
        repositoryId: null,
        context: {
          repo: work.repo,
          runId: row.runId,
          runAttempt: row.runAttempt,
          workflow: row.workflow,
          workflowPath: null,
          ...relayInputs({}),
          startedBy: null,
          triggeredBy: null,
        },
        jobName: row.name,
        pickJobId: null,
        decision: null,
        reason: `${NO_RUNNER}: ${reason}`,
      }).catch((error) => logCleanupError("record blocked pick", work, error)),
    createCheckRun(token, work.repo, pickAccessCheckRun(row.headSha, runUrl, reason)).catch(
      (error) => logCleanupError("post blocked check run", work, error),
    ),
  ]);
}

/** Posts the failed route check, or clears an earlier attempt's once the run routes. */
async function updateRouteCheck(
  env: Env,
  token: string,
  run: RunAttempt,
  failed: { reason: string } | null,
  { fix, repositoryId }: { fix?: FixLink; repositoryId: number | null },
) {
  if (failed) await createCheckRun(token, run.repo, noRouteCheckRun(run, failed.reason, fix));
  else if (
    repositoryId !== null &&
    (await hadUnroutableAttempt(createDb(env.DB), { ...run, repositoryId }))
  )
    await clearNoRouteChecks(token, run);
}

/** The dashboard page that fixes a pick with no runner, or none when the walk didn't run. */
function fixPage(env: Env, skipped: SkippedStep[]): FixLink | undefined {
  if (!skipped.length) return undefined;
  const page = noRunnerPage(skipped);

  return { name: PAGE_NAMES[page], url: `${dashboardUrl(env)}/${page}` };
}

const PAGE_NAMES = {
  usage: "Usage",
  runners: "Runners",
  router: "Router",
} as const;

// How long a job waits on its logs before it completes without them.
const JOB_LOGS_TIMEOUT_MS = 5_000;

// Sends a native job's steps and logs. Returns "sent", or why not, for the job's log line.
async function sendJobLogs(job: ClaimedJob, steps: StepLog[], startedAt: Date) {
  if (!job.resultsUrl) return "no results endpoint";

  if (steps.length === 0) return "no steps";

  try {
    await uploadJobLogs(
      {
        resultsUrl: job.resultsUrl,
        token: job.token,
        planId: job.message.plan.planId,
        jobId: job.message.jobId,
      },
      steps,
      { startedAt, completedAt: new Date() },
      AbortSignal.timeout(JOB_LOGS_TIMEOUT_MS),
    );

    return "sent";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
