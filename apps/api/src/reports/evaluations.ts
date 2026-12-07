// Provider evaluations: try a hosted provider on one of a workspace's workflows without touching
// its Router.
//
// 1. startEvaluation writes an `evaluation` row, then dispatches the workflow on the repo's default
//    branch with the App's Actions write permission. GitHub answers with the run's id, which the
//    row keeps.
// 2. Every relay job in that run asks the gateway where to go as usual; the pick
//    (evaluationRunner) sees the run is an evaluation's and answers the evaluation's label instead
//    of walking the runner order. The pick isn't kept as a route decision, so evaluation runs stay
//    out of the Router's numbers and automatic retries.
// 3. When an attempt finishes, advanceEvaluation re-runs every job of the run as the next attempt,
//    until it has `runs` of them. Every attempt runs the same commit, one after another: the first
//    shows a cold cache, the rest a warm one.
// 4. evaluationReport compares the attempts with the workflow's recent passing runs on the
//    default branch (the baseline), for the whole workflow and per job, split into waiting for a
//    runner and running.
//
// Workflows change only by hand: a workflow needs `workflow_dispatch` and relay jobs before it can
// be evaluated, and the dashboard shows what to add. An evaluation whose workflow lacks
// workflow_dispatch waits, and the next push that runs the workflow dispatches it again
// (resumeWaitingEvaluations).
//
// A repo that doesn't route the workflow on its default branch is evaluated on a branch instead:
// `kinhin-relay benchmark` commits the relay jobs and a push trigger for that branch, starts the
// evaluation with the branch and commit, then pushes. Step 1 then waits for that push's run
// rather than dispatching, and adopts it as attempt 1 from whichever comes first: the run's
// `requested` event (resumeWaitingEvaluations), its first relay job (evaluationRunner), or GitHub's
// run list when it started before the evaluation (startEvaluation). Steps 2 to 4 are the same.

import { billedMinutes, rateFor, runnerClass } from "./runner-rates.ts";
import { inWorkspace, PICK } from "./job-sql.ts";
import {
  HOSTED_PROVIDER_IDS,
  labelForSize,
  listRate,
  type HostedProviderId,
  type PriceBook,
  providerPlans,
  runnerSize,
} from "@kinhin-relay/providers";
import { AppError } from "@kinhin-relay/errors";
import type { WebhookMessage } from "@kinhin-relay/github-webhooks";
import { and, desc, eq, gte, inArray, isNull, lt, notInArray, sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  cancelRun,
  dispatchWorkflow,
  findDispatchedRun,
  findPushRun,
  rerunRun,
} from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { repoDefaultBranch } from "../github/repos-api.ts";
import { loadPriceBook } from "../providers/prices/prices.ts";
import { hostedRunner } from "../ingest/runner-waits.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

import type { JobContext } from "../routing/routing.ts";
import { log } from "../log.ts";
import { errorMessage } from "../errors.ts";
import { enqueueOperatorPing } from "../operator/ping-queue.ts";

const table = schema.evaluation;

type WorkflowRunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

const runs = schema.workflowRun;
const jobs = schema.jobTiming;

/** Attempts per evaluation: one cold, four warm. */
export const EVALUATION_RUNS = 5;

/** How far back the workflow list and the baseline look. */
export const BASELINE_DAYS = 14;

/** How many recent passing runs make the baseline. */
export const BASELINE_RUNS = 20;

// A label like RunsOn's carries the run id, which isn't known before the dispatch, and GitHub's own
// runners aren't something to evaluate against themselves.
export const EVALUABLE_PROVIDERS: readonly HostedProviderId[] = HOSTED_PROVIDER_IDS.filter(
  (id) => id !== "runs-on" && labelForSize(id, 2, 0) !== null,
);

export const isEvaluable = (provider: string): provider is HostedProviderId =>
  (EVALUABLE_PROVIDERS as readonly string[]).includes(provider);

type State = (typeof schema.evaluation.$inferSelect)["state"];

const ACTIVE: State[] = ["dispatching", "waiting", "running"];

// ---- Workflows to pick from ----------------------------------------------------------------------

export interface EvaluationWorkflow {
  repositoryId: number;
  repository: string;
  workflow: string | null;
  /** The workflow's file, such as `.github/workflows/ci.yml`. */
  path: string;
  /** Runs in the last BASELINE_DAYS, first attempts only. */
  runs: number;
  /**
   * Passing runs in that time that the baseline is made of: on the default branch, or from pull
   * requests when none ran there (BaselineFrom).
   */
  baselineRuns: number;
  /** The median baseline run, start to finish, or null with none. */
  medianMs: number | null;
  /** Whether any of its runs had a relay job, so an evaluation can steer its jobs. */
  /** Whether its jobs go through a relay; null while the run history is still importing. */
  relayed: boolean | null;
  /** Whether it was ever started with workflow_dispatch lately: then it surely can be. */
  dispatched: boolean;
}

/** The workspace's workflows that ran lately, busiest first. */
export async function evaluationWorkflows(
  db: Db,
  workspaceId: string,
  now = Date.now(),
): Promise<EvaluationWorkflow[]> {
  const since = now - BASELINE_DAYS * DAY_MS;

  const rows = await db.all<{
    repository_id: number;
    repository: string;
    workflow: string | null;
    path: string;
    runs: number;
    baseline_runs: number;
    pull_request_runs: number;
    dispatched: number;
    relayed: number;
  }>(sql`
    select ${runs.repositoryId} as repository_id, max(${runs.repositoryFullName}) as repository,
      max(${runs.workflowName}) as workflow, ${runs.workflowPath} as path,
      sum(${runs.runAttempt} = 1) as runs,
      sum(${runs.conclusion} = 'success' and ${runs.headBranch} = ${runs.defaultBranch}
        and ${runs.event} <> 'workflow_dispatch') as baseline_runs,
      sum(${runs.conclusion} = 'success' and ${runs.event} = 'pull_request') as pull_request_runs,
      max(${runs.event} = 'workflow_dispatch') as dispatched,
      max(exists (select 1 from ${jobs} where ${jobs.runId} = ${runs.id}
        and ${jobs.runAttempt} = ${runs.runAttempt} and ${PICK})
        -- An evaluation's own run says nothing about how the workflow runs day to day: a branch
        -- evaluation's push run has relay jobs that the default branch doesn't.
        and not exists (select 1 from ${table} where ${table.repositoryId} = ${runs.repositoryId}
          and ${table.runId} = ${runs.id})) as relayed
    from ${runs}
    where ${inWorkspace(workspaceId, runs.installationId)} and ${runs.runStartedAt} >= ${since}
      and ${runs.workflowPath} is not null
    group by ${runs.repositoryId}, ${runs.workflowPath}`);

  const medians = await Promise.all(
    rows.map((row) =>
      baselineSpans(db, workspaceId, row.repository_id, row.path, now).then(({ spans }) =>
        median(spans.map((span) => span.ms)),
      ),
    ),
  );

  return rows
    .map((row, i) => ({
      repositoryId: row.repository_id,
      repository: row.repository,
      workflow: row.workflow,
      path: row.path,
      runs: Number(row.runs),
      baselineRuns: Number(row.baseline_runs) || Number(row.pull_request_runs),
      medianMs: medians[i] ?? null,
      relayed: Boolean(row.relayed),
      dispatched: Boolean(row.dispatched),
    }))
    .sort((a, b) => b.runs - a.runs || a.path.localeCompare(b.path));
}

// ---- Starting and stopping -----------------------------------------------------------------------

export interface StartRequest {
  workspaceId: string;
  installationId: number;
  userId: string | null;
  repositoryId: number;
  workflowPath: string;
  provider: string;
  vcpus: number;
  /** The workflow's name, when the dashboard knows it from GitHub rather than from runs. */
  workflowName?: string | null;
  /**
   * A branch and the commit about to be pushed to it, from `kinhin-relay benchmark`: attempt 1 is
   * that push's run instead of a dispatch on the default branch.
   */
  push?: { branch: string; sha: string };
}

/**
 * Writes the evaluation, then dispatches its workflow. The row exists before GitHub can queue the
 * run, so the run's first relay job finds it (evaluationRunner waits for the run id briefly).
 */
export async function startEvaluation(env: Env, db: Db, request: StartRequest) {
  if (!isEvaluable(request.provider))
    throw new AppError("INVALID_REQUEST", { message: "That provider can't be evaluated." });
  const label = labelForSize(request.provider, request.vcpus, 0);

  if (!label) throw new AppError("INVALID_REQUEST", { message: "That size isn't offered." });

  const repo = await db
    .select({ fullName: schema.githubRepository.fullName })
    .from(schema.githubRepository)
    .where(
      and(
        eq(schema.githubRepository.id, request.repositoryId),
        eq(schema.githubRepository.installationId, request.installationId),
        isNull(schema.githubRepository.removedAt),
      ),
    )
    .get();

  if (!repo) throw new AppError("NOT_FOUND", { message: "Kinhin Relay can't see that repo." });
  await expirePushWaits(db, request.repositoryId, request.workflowPath);

  const active = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.repositoryId, request.repositoryId),
        eq(table.workflowPath, request.workflowPath),
        inArray(table.state, ACTIVE),
      ),
    )
    .get();

  if (active) throw new AppError("EVALUATION_ACTIVE");

  const token = await appInstallationToken(env, request.installationId);
  const ref = request.push?.branch ?? (await repoDefaultBranch(token, repo.fullName));

  const latestName = await db
    .select({ name: runs.workflowName })
    .from(runs)
    .where(
      and(eq(runs.repositoryId, request.repositoryId), eq(runs.workflowPath, request.workflowPath)),
    )
    .orderBy(desc(runs.githubUpdatedAt))
    .get();

  const id = crypto.randomUUID();
  await db.insert(table).values({
    id,
    workspaceId: request.workspaceId,
    installationId: request.installationId,
    repositoryId: request.repositoryId,
    repositoryFullName: repo.fullName,
    workflowPath: request.workflowPath,
    workflowName: latestName?.name ?? request.workflowName ?? null,
    provider: request.provider,
    vcpus: request.vcpus,
    label,
    ref,
    headSha: request.push?.sha ?? null,
    runs: EVALUATION_RUNS,
    state: request.push ? "waiting" : "dispatching",
    startedById: request.userId,
  });
  await Promise.all([
    enqueueOperatorPing({ kind: "evaluation", evaluationId: id }),
    startEvaluationWorkflow(env, id),
  ]);

  if (request.push) await lookForPushRun(env, db, id);
  else await dispatch(env, db, id);

  return id;
}

// Why an evaluation that never got its run ended: a branch evaluation's push never ran the
// workflow, or the workflow never got its workflow_dispatch trigger.
const PUSH_NEVER_RAN = "The push never started the workflow.";
const NO_DISPATCH = "workflow_dispatch was never added.";

/** How long a branch evaluation waits for its push's run before it gives up. */
const PUSH_WAIT_MS = 15 * 60 * 1000;

/**
 * Makes `runId` attempt 1 of the branch evaluation waiting for the push of `sha`, if one is.
 * Claiming only a row with no run yet means the run event, the relay job and the run list can
 * race, and the first one wins.
 */
async function adoptPushRun(
  db: Db,
  repositoryId: number,
  workflowPath: string,
  sha: string,
  runId: number,
) {
  const [row] = await db
    .update(table)
    .set({ runId, state: "running", attempt: 1, error: null })
    .where(
      and(
        eq(table.repositoryId, repositoryId),
        eq(table.workflowPath, workflowPath),
        eq(table.headSha, sha.toLowerCase()),
        eq(table.state, "waiting"),
        isNull(table.runId),
      ),
    )
    .returning({ id: table.id, provider: table.provider, label: table.label });

  return row ?? null;
}

/** For a branch evaluation started after its push: adopt the run GitHub already lists. */
async function lookForPushRun(env: Env, db: Db, id: string) {
  const row = await db.select().from(table).where(eq(table.id, id)).get();

  if (!row?.headSha || row.state !== "waiting") return;
  const token = await appInstallationToken(env, row.installationId);

  const runId = await findPushRun(
    token,
    row.repositoryFullName,
    row.workflowPath,
    row.ref,
    row.headSha,
  ).catch(() => null);

  if (runId) await adoptPushRun(db, row.repositoryId, row.workflowPath, row.headSha, runId);
}

/** Fails a workflow's branch evaluations whose push never ran it, so a new one can start. */
async function expirePushWaits(
  db: Db,
  repositoryId: number,
  workflowPath: string,
  now = Date.now(),
) {
  await db
    .update(table)
    .set({
      state: "failed",
      error: PUSH_NEVER_RAN,
      finishedAt: new Date(now),
    })
    .where(
      and(
        eq(table.repositoryId, repositoryId),
        eq(table.workflowPath, workflowPath),
        eq(table.state, "waiting"),
        sql`${table.headSha} is not null`,
        lt(table.createdAt, new Date(now - PUSH_WAIT_MS)),
      ),
    );
}

/** How long a waiting evaluation keeps looking for its workflow_dispatch trigger. */
const WAITING_MS = DAY_MS;

/**
 * Dispatches an evaluation's workflow and keeps its run id. A workflow without workflow_dispatch
 * leaves it waiting (no_dispatch) for someone to add the trigger; any other refusal fails it.
 */
export async function dispatch(env: Env, db: Db, id: string) {
  const row = await db.select().from(table).where(eq(table.id, id)).get();

  if (!row || (row.state !== "dispatching" && row.state !== "waiting")) return;

  // A branch evaluation's attempt 1 is its push's run, never a dispatch.
  if (row.headSha) return;
  await db.update(table).set({ state: "dispatching", error: null }).where(eq(table.id, id));
  const token = await appInstallationToken(env, row.installationId);
  const dispatchedAt = Date.now();
  const result = await dispatchWorkflow(token, row.repositoryFullName, row.workflowPath, row.ref);

  if (!result.ok) {
    if (result.status === 422 && /workflow_dispatch/i.test(result.message)) {
      await db
        .update(table)
        .set({ state: "waiting", error: "no_dispatch" })
        .where(eq(table.id, id));

      return;
    }

    await finish(db, id, "failed", result.message);
    throw new AppError("EVALUATION_NOT_STARTED");
  }

  const runId =
    result.runId ??
    (await findDispatchedRun(
      token,
      row.repositoryFullName,
      row.workflowPath,
      row.ref,
      dispatchedAt,
    ));

  if (!runId) {
    await finish(db, id, "failed", "GitHub didn't say which run it started.");
    throw new AppError("EVALUATION_NOT_STARTED");
  }

  await db.update(table).set({ runId, state: "running" }).where(eq(table.id, id));
}

/** Tries a waiting evaluation again, from the dashboard. */
export async function retryEvaluation(env: Env, db: Db, workspaceId: string, id: string) {
  const row = await db
    .select({ state: table.state })
    .from(table)
    .where(and(eq(table.id, id), eq(table.workspaceId, workspaceId)))
    .get();

  if (!row) throw new AppError("NOT_FOUND");

  if (row.state !== "waiting") return;
  await dispatch(env, db, id);
  await lookForPushRun(env, db, id);
}

/**
 * A push ran a waiting evaluation's workflow. A branch evaluation waiting for that commit adopts
 * the run as attempt 1. Otherwise, on the evaluation's branch, the push may have added
 * workflow_dispatch, so dispatch again; evaluations waiting longer than WAITING_MS give up.
 */
export async function resumeWaitingEvaluations(env: Env, db: Db, message: WorkflowRunMessage) {
  const { run, repository } = message;

  if (message.action !== "requested" || run.event !== "push" || !run.workflowPath) return;

  if (run.headSha && (await adoptPushRun(db, repository.id, run.workflowPath, run.headSha, run.id)))
    return;

  const waiting = await db
    .select({ id: table.id, ref: table.ref, createdAt: table.createdAt })
    .from(table)
    .where(
      and(
        eq(table.repositoryId, repository.id),
        eq(table.workflowPath, run.workflowPath),
        eq(table.state, "waiting"),
        isNull(table.headSha),
      ),
    );

  for (const row of waiting) {
    if (Date.now() - row.createdAt.getTime() > WAITING_MS) {
      await finish(db, row.id, "failed", NO_DISPATCH);
      continue;
    }

    if (row.ref === run.headBranch) await dispatch(env, db, row.id).catch(() => undefined);
  }
}

/**
 * Stops an evaluation: no more attempts, and the one running is cancelled. The attempts that
 * finished stay in its comparison (evaluationReport), so stopping early still has results.
 */
export async function cancelEvaluation(env: Env, db: Db, workspaceId: string, id: string) {
  const row = await db
    .select()
    .from(table)
    .where(and(eq(table.id, id), eq(table.workspaceId, workspaceId)))
    .get();

  if (!row) throw new AppError("NOT_FOUND");

  if (!ACTIVE.includes(row.state)) return;
  await finish(db, id, "cancelled", null);
  await Promise.all([stopEvaluationWorkflow(env, id), cancelEvaluationRun(env, row)]);
}

async function cancelEvaluationRun(env: Env, row: typeof table.$inferSelect) {
  if (!row.runId) return;
  const token = await appInstallationToken(env, row.installationId);
  const error = await cancelRun(token, row.repositoryFullName, row.runId);

  if (error)
    log.warn("evaluation.cancel_failed", "evaluation cancel failed", { id: row.id, error });
}

/** Stops a cancelled evaluation's Workflow; one already stopped, or never started, is fine. */
async function stopEvaluationWorkflow(env: Env, id: string) {
  if (!env.EVALUATIONS) return;
  await env.EVALUATIONS.get(id)
    .then((instance) => instance.terminate())
    .catch((error: unknown) => {
      if (!/not[ _]found/i.test(errorMessage(error)))
        log.warn("evaluation.workflow_not_stopped", "evaluation workflow not stopped", {
          id,
          error,
        });
    });
}

function finish(db: Db, id: string, state: State, error: string | null) {
  return db
    .update(table)
    .set({ state, error, finishedAt: new Date() })
    .where(and(eq(table.id, id), inArray(table.state, ACTIVE)));
}

// ---- The pick ------------------------------------------------------------------------------------

// How long a relay job of a run our App dispatched waits for its evaluation's run id, and how often
// it looks. GitHub can queue the run's first job before its dispatch answer reaches us.
const RUN_ID_WAIT_MS = 10_000;
const RUN_ID_POLL_MS = 1_000;

export interface EvaluationPick {
  evaluationId: string;
  provider: HostedProviderId;
  label: string;
}

/**
 * The evaluation whose run this relay job belongs to, or null for any other run. A first attempt
 * whose commit a branch evaluation is waiting for adopts the run here, since its relay job can
 * come before the run's own event. Only a run an App started with workflow_dispatch, while one of
 * its workflow's evaluations is still waiting for its run id, waits at all; every other job is
 * answered at once.
 */
export async function evaluationRunner(
  db: Db,
  repositoryId: number,
  context: Pick<JobContext, "runId" | "runAttempt" | "workflowPath" | "startedBy" | "sha">,
  { waitMs = RUN_ID_WAIT_MS, pollMs = RUN_ID_POLL_MS, sleep = defaultSleep } = {},
): Promise<EvaluationPick | null> {
  const deadline = Date.now() + waitMs;

  // The evaluation that has this run, or undefined when none has it yet.
  const byRun = async () => {
    const row = await db
      .select({ id: table.id, provider: table.provider, label: table.label, state: table.state })
      .from(table)
      .where(and(eq(table.repositoryId, repositoryId), eq(table.runId, context.runId)))
      .get();

    return (
      row &&
      (row.state === "running" && isEvaluable(row.provider)
        ? { evaluationId: row.id, provider: row.provider, label: row.label }
        : null)
    );
  };

  for (;;) {
    const found = await byRun();

    if (found !== undefined) return found;

    if (context.sha && context.workflowPath && context.runAttempt === 1) {
      const adopted = await adoptPushRun(
        db,
        repositoryId,
        context.workflowPath,
        context.sha,
        context.runId,
      );

      if (adopted && isEvaluable(adopted.provider))
        return { evaluationId: adopted.id, provider: adopted.provider, label: adopted.label };
      // A run's relay jobs ask at once: another of them can adopt the run between the lookup
      // above and this job's try, so look again before routing it as usual.
      const now = await byRun();

      if (now !== undefined) return now;
    }

    if (!startedByApp(context) || !context.workflowPath || Date.now() >= deadline) return null;

    const waiting = await db
      .select({ id: table.id })
      .from(table)
      .where(
        and(
          eq(table.repositoryId, repositoryId),
          eq(table.workflowPath, context.workflowPath),
          eq(table.state, "dispatching"),
        ),
      )
      .get();

    if (!waiting) return null;
    await sleep(pollMs);
  }
}

const startedByApp = (context: Pick<JobContext, "startedBy">) =>
  context.startedBy?.login.endsWith("[bot]") ?? false;

const defaultSleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- The next attempt ----------------------------------------------------------------------------

/**
 * On an evaluation run's `completed`: re-run it as the next attempt, or finish. Only the attempt
 * running now counts. An evaluation with a Workflow (src/workflows/evaluation.ts) gets the event
 * and moves on there; one started before it existed moves on here.
 */
export async function advanceEvaluation(env: Env, db: Db, message: WorkflowRunMessage) {
  const { run, repository } = message;

  if (message.action !== "completed") return;

  const row = await db
    .select({ id: table.id, state: table.state, attempt: table.attempt })
    .from(table)
    .where(and(eq(table.repositoryId, repository.id), eq(table.runId, run.id)))
    .get();

  if (!row || row.state !== "running" || row.attempt !== run.runAttempt) return;
  const finished: FinishedAttempt = { runAttempt: run.runAttempt, conclusion: run.conclusion };
  const workflow = await evaluationWorkflow(env, row.id);

  if (workflow) {
    await workflow.sendEvent({ type: ATTEMPT_FINISHED, payload: finished });

    return;
  }

  // TODO: remove this path once evaluations started before the Workflow have all ended (they
  // give up within a day of their last event, so by mid-December 2026).
  if ((await settleAttempt(db, row.id, finished)) !== "rerun") return;

  try {
    await rerunAttempt(env, db, row.id);
  } catch (error) {
    await failRerun(db, row.id, run.runAttempt + 1, errorMessage(error));
  }
}

/** The event an evaluation's Workflow waits for when one of its attempts finishes. */
export const ATTEMPT_FINISHED = "attempt_finished";

/** How an evaluation's attempt ended, from its run's `completed` event. */
export interface FinishedAttempt {
  runAttempt: number;
  conclusion: string | null;
}

/**
 * The running Workflow instance for an evaluation, or null for one started before evaluations had
 * a Workflow, or whose instance stopped. Any other error throws, so the webhook is retried.
 */
async function evaluationWorkflow(env: Env, id: string) {
  if (!env.EVALUATIONS) return null;

  try {
    const instance = await env.EVALUATIONS.get(id);
    const { status } = await instance.status();

    return status === "errored" || status === "terminated" || status === "complete"
      ? null
      : instance;
  } catch (error) {
    if (/not[ _]found/i.test(errorMessage(error))) return null;
    throw error;
  }
}

/**
 * Starts the Workflow that sees a new evaluation through. Without one, the webhooks move it on as
 * before, so a failure here only logs.
 */
async function startEvaluationWorkflow(env: Env, id: string) {
  if (!env.EVALUATIONS) return;
  await env.EVALUATIONS.create({ id, params: { evaluationId: id } }).catch((error: unknown) =>
    log.error("evaluation.workflow_not_started", "evaluation workflow not started", {
      id,
      error,
    }),
  );
}

/**
 * After an attempt finished: ends the evaluation on a failed attempt or its last one, or claims the
 * next attempt by raising `attempt` ("rerun": call rerunAttempt next). "stale" means the event
 * was for an attempt that isn't running now, such as a redelivered one.
 */
export async function settleAttempt(
  db: Db,
  id: string,
  { runAttempt, conclusion }: FinishedAttempt,
): Promise<"rerun" | "ended" | "stale"> {
  const row = await db
    .select({ state: table.state, attempt: table.attempt, runs: table.runs, runId: table.runId })
    .from(table)
    .where(eq(table.id, id))
    .get();

  if (!row?.runId || row.state !== "running" || row.attempt !== runAttempt) return "stale";

  if (conclusion !== "success") {
    await finish(db, id, "failed", await failedRunText(db, row.runId, runAttempt, conclusion));

    return "ended";
  }

  if (runAttempt >= row.runs) {
    await finish(db, id, "done", null);

    return "ended";
  }

  const claimed = await db
    .update(table)
    .set({ attempt: runAttempt + 1 })
    .where(and(eq(table.id, id), eq(table.attempt, runAttempt), eq(table.state, "running")))
    .returning({ id: table.id });

  return claimed.length ? "rerun" : "stale";
}

/** Asks GitHub to re-run an evaluation's run as its next attempt. Throws when GitHub refuses. */
export async function rerunAttempt(env: Env, db: Db, id: string) {
  const row = await db.select().from(table).where(eq(table.id, id)).get();

  if (!row?.runId || row.state !== "running") return;
  const token = await appInstallationToken(env, row.installationId);
  const error = await rerunRun(token, row.repositoryFullName, row.runId);

  if (error) throw new Error(error);
}

/** Ends an evaluation whose next attempt GitHub wouldn't start. */
export async function failRerun(db: Db, id: string, attempt: number, error: string) {
  await finish(db, id, "failed", `GitHub didn't start run ${attempt}: ${error}`);
}

/**
 * Where an evaluation without its run yet stands, for its Workflow: still waiting with `msLeft`
 * before it gives up, running, or ended. A branch evaluation waits PUSH_WAIT_MS for its push's
 * run; one waiting for workflow_dispatch waits WAITING_MS.
 */
export async function waitingState(
  db: Db,
  id: string,
  now = Date.now(),
): Promise<
  { state: "waiting"; msLeft: number; reason: string } | { state: "running" } | { state: "ended" }
> {
  const row = await db
    .select({ state: table.state, headSha: table.headSha, createdAt: table.createdAt })
    .from(table)
    .where(eq(table.id, id))
    .get();

  if (!row || !ACTIVE.includes(row.state)) return { state: "ended" };

  if (row.state === "running") return { state: "running" };
  const [waitMs, reason] = row.headSha ? [PUSH_WAIT_MS, PUSH_NEVER_RAN] : [WAITING_MS, NO_DISPATCH];

  return { state: "waiting", msLeft: row.createdAt.getTime() + waitMs - now, reason };
}

/** Ends an evaluation that never got its run, saying why (waitingState's `reason`). */
export async function giveUpWaiting(db: Db, id: string, reason: string) {
  await finish(db, id, "failed", reason);
}

/** Ends a running evaluation whose attempt never finished. */
export async function giveUpAttempt(db: Db, id: string) {
  const row = await db
    .select({ state: table.state, attempt: table.attempt })
    .from(table)
    .where(eq(table.id, id))
    .get();

  if (row?.state !== "running") return;
  await finish(db, id, "failed", `Run ${row.attempt} didn't finish within a day.`);
}

/**
 * Why an attempt ended, for the evaluation's `error`: its first failed job and the step it failed
 * at, such as "Run 1 failed: Test failed at Set up runner." Jobs' own events usually land before
 * the run's `completed`; when none has yet, it says only how the run ended.
 */
const ENDED: Record<string, string> = {
  failure: "failed",
  cancelled: "was cancelled",
  timed_out: "timed out",
};

export async function failedRunText(
  db: Db,
  runId: number,
  runAttempt: number,
  conclusion: string | null,
) {
  const failed = await db
    .select({ name: jobs.name, failedStep: jobs.failedStep })
    .from(jobs)
    .where(
      and(
        eq(jobs.runId, runId),
        eq(jobs.runAttempt, runAttempt),
        inArray(jobs.conclusion, ["failure", "timed_out"]),
      ),
    )
    .orderBy(jobs.completedAt)
    .all();

  const first = failed[0];

  if (!first) return `Run ${runAttempt} ${ENDED[conclusion ?? ""] ?? "ended"}.`;
  const step = first.failedStep?.replace(/^\d+\. /, "");
  const more = failed.length > 1 ? ` (and ${failed.length - 1} more)` : "";

  return `Run ${runAttempt} failed: ${first.name}${more} failed${step ? ` at ${step}` : ""}.`;
}

// ---- The comparison ------------------------------------------------------------------------------

/** Where a job's time went, in ms: waiting for a runner, then running. */
export interface Split {
  waitMs: number;
  runMs: number;
}

export interface AttemptJob {
  /** The GitHub job's id, for reading why it failed (GET /runs/jobs/:id/failure). */
  id: number;
  name: string;
  status: "queued" | "running" | "done";
  conclusion: string | null;
  /** The step that failed, such as "2. Set up runner", once a failed job finished. */
  failedStep: string | null;
  split: Split | null;
  /** What it cost at its runner's list price once finished (see runUsd), or null without one. */
  usd: number | null;
  /** Whether it ran on the evaluated provider: jobs without a relay keep their own runner. */
  onProvider: boolean;
}

export interface Attempt {
  attempt: number;
  status: "waiting" | "running" | "done";
  conclusion: string | null;
  /** First job queued to last job finished, once done. */
  ms: number | null;
  /** What the run cost at list prices once done (see runUsd), or null when a job has no price. */
  usd: number | null;
  jobs: AttemptJob[];
}

export interface JobComparison {
  name: string;
  baseline: Split | null;
  cold: Split | null;
  warm: Split | null;
  /** Medians of what the job cost at list prices: today, run 1, and runs 2 on. */
  usd: { baseline: number | null; cold: number | null; warm: number | null };
  onProvider: boolean;
}

export interface EvaluationReport {
  id: string;
  state: State;
  error: string | null;
  provider: string;
  vcpus: number;
  label: string;
  repositoryId: number;
  repository: string;
  workflow: string | null;
  workflowPath: string;
  ref: string;
  runs: number;
  runId: number | null;
  createdAt: number;
  finishedAt: number | null;
  attempts: Attempt[];
  /** On a pushed branch: the commit whose push run is attempt 1. Null for a dispatched one. */
  headSha: string | null;
  /** Medians of the baseline's runs; `usd` counts only runs whose every job has a price. */
  baseline: {
    from: BaselineFrom;
    runs: number;
    medianMs: number | null;
    waitMs: number | null;
    usd: number | null;
  };
  /** The evaluation's medians: run 1, and runs 2 on. */
  cold: { ms: number | null; waitMs: number | null; usd: number | null };
  warm: { ms: number | null; waitMs: number | null; usd: number | null };
  jobs: JobComparison[];
  /** Runs of the workflow on the provider since the evaluation (routedRunsSince). */
  routedRuns: number;
}

type JobRow = Pick<
  typeof jobs.$inferSelect,
  | "id"
  | "name"
  | "failedStep"
  | "labels"
  | "runnerGroupName"
  | "conclusion"
  | "queuedAt"
  | "startedAt"
  | "completedAt"
  | "runAttempt"
>;

const jobColumns = {
  id: jobs.id,
  name: jobs.name,
  failedStep: jobs.failedStep,
  labels: jobs.labels,
  runnerGroupName: jobs.runnerGroupName,
  conclusion: jobs.conclusion,
  queuedAt: jobs.queuedAt,
  startedAt: jobs.startedAt,
  completedAt: jobs.completedAt,
  runAttempt: jobs.runAttempt,
};

/** The workspace's recent evaluations, newest first, optionally of one provider. */
export async function listEvaluations(db: Db, workspaceId: string, provider?: string) {
  const rows = await db
    .select()
    .from(table)
    .where(
      provider
        ? and(eq(table.workspaceId, workspaceId), eq(table.provider, provider))
        : eq(table.workspaceId, workspaceId),
    )
    .orderBy(desc(table.createdAt))
    .limit(20);

  return rows.map((row) => ({
    id: row.id,
    state: row.state,
    provider: row.provider,
    repository: row.repositoryFullName,
    workflow: row.workflowName,
    workflowPath: row.workflowPath,
    attempt: row.attempt,
    runs: row.runs,
    createdAt: row.createdAt.getTime(),
  }));
}

/** How long an evaluation stays on its provider's page: after that, Performance says more. */
export const RECENT_DAYS = 30;

export interface RecentEvaluation {
  id: string;
  state: State;
  provider: string;
  repositoryId: number;
  repository: string;
  workflow: string | null;
  workflowPath: string;
  vcpus: number;
  attempt: number;
  runs: number;
  createdAt: number;
  /** Attempts that finished, and their median time and cost (warm runs, else the cold one). */
  finished: number;
  ms: number | null;
  usd: number | null;
  /** The workflow's recent runs the evaluation compares against. */
  baselineMs: number | null;
  baselineUsd: number | null;
  /** Runs of the workflow on the provider since, evaluations left out: it's been adopted. */
  routedRuns: number;
}

/**
 * A provider's evaluations from the last RECENT_DAYS days, and any still going, newest first, each
 * with its headline numbers. Reads each one's report, so it's kept to a few.
 */
export async function recentEvaluations(
  db: Db,
  workspaceId: string,
  provider: string,
  now = Date.now(),
): Promise<RecentEvaluation[]> {
  const rows = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.workspaceId, workspaceId),
        eq(table.provider, provider),
        sql`(${table.createdAt} >= ${now - RECENT_DAYS * DAY_MS} or ${inArray(table.state, ACTIVE)})`,
      ),
    )
    .orderBy(desc(table.createdAt))
    .limit(RECENT_LIMIT);

  const reports = await Promise.all(rows.map((row) => evaluationReport(db, workspaceId, row.id)));

  return reports.map((report) => {
    const finished = report.attempts.filter((attempt) => attempt.status === "done").length;
    const side = report.warm.ms !== null ? report.warm : report.cold;

    return {
      id: report.id,
      state: report.state,
      provider: report.provider,
      repositoryId: report.repositoryId,
      repository: report.repository,
      workflow: report.workflow,
      workflowPath: report.workflowPath,
      vcpus: report.vcpus,
      attempt: Math.min(
        report.attempts.find((a) => a.status !== "done")?.attempt ?? finished,
        report.runs,
      ),
      runs: report.runs,
      createdAt: report.createdAt,
      finished,
      ms: side.ms,
      usd: side.usd,
      baselineMs: report.baseline.medianMs,
      baselineUsd: report.baseline.usd,
      routedRuns: report.routedRuns,
    };
  });
}

/** Most evaluations recentEvaluations lists. */
export const RECENT_LIMIT = 10;

/** Most jobs routedRunsSince reads; past this the count is a floor, which is plenty to say "adopted". */
const ROUTED_JOB_LIMIT = 2000;

/**
 * How many runs of a workflow ran a job on `provider` since `since`, leaving out every evaluation's
 * runs: the evaluation's workflow in real CI. Reads job_timing_job_idx (repository, workflow).
 */
export async function routedRunsSince(
  db: Db,
  workspaceId: string,
  ref: { repositoryId: number; workflow: string | null; provider: string; since: Date },
): Promise<number> {
  const [rows, evaluated] = await Promise.all([
    db
      .select({ runId: jobs.runId, labels: jobs.labels, runnerGroupName: jobs.runnerGroupName })
      .from(jobs)
      .where(
        and(
          eq(jobs.repositoryId, ref.repositoryId),
          ref.workflow === null
            ? sql`${jobs.workflowName} is null`
            : eq(jobs.workflowName, ref.workflow),
          gte(jobs.completedAt, ref.since),
          inWorkspace(workspaceId),
          sql`${jobs.startedAt} is not null and not ${PICK}`,
        ),
      )
      .limit(ROUTED_JOB_LIMIT),
    db
      .select({ runId: table.runId })
      .from(table)
      .where(and(eq(table.workspaceId, workspaceId), eq(table.repositoryId, ref.repositoryId))),
  ]);

  const skip = new Set(evaluated.map((row) => row.runId));
  const runIds = new Set<number>();

  for (const row of rows)
    if (
      !skip.has(row.runId) &&
      hostedRunner(row.labels, row.runnerGroupName)?.provider === ref.provider
    )
      runIds.add(row.runId);

  return runIds.size;
}

export async function evaluationReport(
  db: Db,
  workspaceId: string,
  id: string,
): Promise<EvaluationReport> {
  const row = await db
    .select()
    .from(table)
    .where(and(eq(table.id, id), eq(table.workspaceId, workspaceId)))
    .get();

  if (!row) throw new AppError("NOT_FOUND");

  const [ownJobs, { spans: baseline, from: baselineFrom }, book, routedRuns] = await Promise.all([
    row.runId
      ? db
          .select(jobColumns)
          .from(jobs)
          .where(and(eq(jobs.repositoryId, row.repositoryId), eq(jobs.runId, row.runId)))
      : Promise.resolve([] as JobRow[]),
    baselineSpans(db, workspaceId, row.repositoryId, row.workflowPath, row.createdAt.getTime()),
    loadPriceBook(db),
    routedRunsSince(db, workspaceId, {
      repositoryId: row.repositoryId,
      workflow: row.workflowName,
      provider: row.provider,
      since: row.createdAt,
    }),
  ]);

  // Priced at each runner's charge rate even where it costs nothing today (GitHub's included
  // minutes, or a public repo), so the comparison is like for like.
  const usdOf = (rows: JobRow[]) => runUsd(book, rows, true);
  const real = (rows: JobRow[]) => rows.filter((job) => !isPick(job));
  const byAttempt = Map.groupBy(real(ownJobs), (job) => job.runAttempt);
  const providerJob = (job: JobRow) => job.labels.includes(row.label);

  const attempts: Attempt[] = Array.from({ length: row.runs }, (_, i) => {
    const attempt = i + 1;

    // Stopping cancels the attempt going then: it never finished, so it counts as not run, and
    // the comparison keeps only the attempts before it.
    const stoppedMidway =
      row.state === "cancelled" &&
      attempt === row.attempt &&
      runConclusion(byAttempt.get(attempt) ?? []) !== "success";

    const attemptJobs = stoppedMidway ? [] : (byAttempt.get(attempt) ?? []);

    const done =
      attemptJobs.length > 0 &&
      attemptJobs.every((job) => job.completedAt) &&
      (attempt < row.attempt || row.state !== "running");

    return {
      attempt,
      status: done ? "done" : attemptJobs.length > 0 ? "running" : "waiting",
      conclusion: done ? runConclusion(attemptJobs) : null,
      ms: done ? spanMs(attemptJobs) : null,
      usd: done ? usdOf(attemptJobs) : null,
      jobs: attemptJobs
        .map((job) => ({
          id: job.id,
          name: job.name,
          status: job.completedAt ? "done" : job.startedAt ? "running" : "queued",
          conclusion: job.conclusion,
          failedStep: job.failedStep,
          split: splitOf(job),
          usd: job.completedAt ? usdOf([job]) : null,
          onProvider: providerJob(job),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)) as AttemptJob[],
    };
  });

  // Only passing attempts are compared: a failed one stopped partway, so its time says nothing.
  const finished = attempts.filter(
    (attempt) => attempt.status === "done" && attempt.conclusion === "success",
  );

  const cold = finished.filter((attempt) => attempt.attempt === 1);
  const warm = finished.filter((attempt) => attempt.attempt > 1);

  const ownUsd = (list: Attempt[], name: string) =>
    medianUsd(
      list.flatMap((attempt) =>
        attempt.jobs.flatMap((job) =>
          job.name === name && job.split && job.conclusion === "success" ? [job.usd] : [],
        ),
      ),
    );

  const ownSplits = (list: Attempt[], name: string) =>
    list.flatMap((attempt) =>
      attempt.jobs.flatMap((job) =>
        job.name === name && job.split && job.conclusion === "success" ? [job.split] : [],
      ),
    );

  const baselineJobs = Map.groupBy(
    baseline.flatMap((span) => span.jobs).filter((job) => job.conclusion === "success"),
    (job) => job.name,
  );

  const names = [
    ...new Set([
      ...attempts.flatMap((attempt) => attempt.jobs.map((job) => job.name)),
      ...baselineJobs.keys(),
    ]),
  ].sort();

  return {
    id: row.id,
    state: row.state,
    error: row.error,
    provider: row.provider,
    vcpus: row.vcpus,
    label: row.label,
    repositoryId: row.repositoryId,
    repository: row.repositoryFullName,
    workflow: row.workflowName,
    workflowPath: row.workflowPath,
    ref: row.ref,
    headSha: row.headSha,
    runs: row.runs,
    runId: row.runId,
    createdAt: row.createdAt.getTime(),
    finishedAt: row.finishedAt?.getTime() ?? null,
    attempts,
    baseline: {
      from: baselineFrom,
      runs: baseline.length,
      medianMs: median(baseline.map((span) => span.ms)),
      waitMs: median(
        baseline.flatMap((span) => span.jobs.flatMap((job) => splitOf(job)?.waitMs ?? [])),
      ),
      usd: medianUsd(baseline.map((span) => usdOf(span.jobs))),
    },
    cold: summary(cold),
    warm: summary(warm),
    jobs: names.map((name) => ({
      name,
      baseline: medianSplit((baselineJobs.get(name) ?? []).flatMap((job) => splitOf(job) ?? [])),
      cold: medianSplit(ownSplits(cold, name)),
      warm: medianSplit(ownSplits(warm, name)),
      usd: {
        baseline: medianUsd((baselineJobs.get(name) ?? []).map((job) => usdOf([job]))),
        cold: ownUsd(cold, name),
        warm: ownUsd(warm, name),
      },
      onProvider: attempts.some((attempt) =>
        attempt.jobs.some((job) => job.name === name && job.onProvider),
      ),
    })),
    routedRuns,
  };
}

function summary(attempts: Attempt[]) {
  return {
    ms: median(attempts.flatMap((attempt) => attempt.ms ?? [])),
    waitMs: median(
      attempts.flatMap((attempt) => attempt.jobs.flatMap((job) => job.split?.waitMs ?? [])),
    ),
    usd: medianUsd(attempts.map((attempt) => attempt.usd)),
  };
}

// ---- Cost ----------------------------------------------------------------------------------------

/**
 * What a run's jobs cost at list prices, in USD: each job's billed minutes (run time rounded up,
 * as GitHub bills) times its runner's per-minute price on the day it ran. GitHub's runners follow
 * the job-times rules (free in public repos, self-hosted runners and machines free); a hosted
 * provider's runner takes its list price, or its plan's 2 vCPU minute scaled by size when the price
 * list has none. Null when any job ran somewhere without a price. Free minutes, plan fees and
 * discounts aren't counted, so this is what a minute lists at, not what the bill says.
 */
export function runUsd(
  book: PriceBook,
  rows: JobRow[],
  isPrivate: boolean | null | undefined,
): number | null {
  let usd = 0;

  for (const job of rows) {
    if (!job.startedAt || !job.completedAt) continue;
    const at = job.completedAt.getTime();
    const minutes = billedMinutes(at - job.startedAt.getTime());
    const rate = jobRate(book, job, isPrivate, at);

    if (rate === null) return null;
    usd += minutes * rate;
  }

  return usd;
}

/** A job's runner's list price per minute on the day `at`, as runUsd prices it, or null. */
export function jobRate(
  book: PriceBook,
  job: Pick<JobRow, "labels" | "runnerGroupName">,
  isPrivate: boolean | null | undefined,
  at: number,
): number | null {
  const hosted = hostedRunner(job.labels, job.runnerGroupName);

  return hosted && hosted.provider !== "github"
    ? providerRate(book, hosted.provider, hosted.label.toLowerCase(), at)
    : rateFor(book, runnerClass(job.labels, job.runnerGroupName), isPrivate, at);
}

function providerRate(book: PriceBook, provider: string, label: string, at: number) {
  const listed = listRate(book, provider as HostedProviderId, label, at);

  if (listed !== null) return listed;
  const perMinute = providerPlans(provider)?.perMinute;
  const vcpus = runnerSize(provider, label)?.vcpus;

  return perMinute && vcpus ? (perMinute / 2) * vcpus : null;
}

function medianUsd(values: (number | null)[]): number | null {
  const known = values.filter((usd): usd is number => usd !== null);

  if (known.length === 0) return null;
  const sorted = known.sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);

  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface Span {
  ms: number;
  jobs: JobRow[];
}

/**
 * Where a baseline's runs come from: the default branch, or pull requests for a workflow that runs
 * only on them.
 */
export type BaselineFrom = "default_branch" | "pull_request";

/**
 * The workflow's last BASELINE_RUNS passing runs on its default branch over BASELINE_DAYS before
 * `before`, each as its jobs and their span (first queued to last finished). Dispatched runs are
 * left out, which leaves out every dispatched evaluation's. With none on the default branch, its
 * passing pull request runs instead, which leaves out a branch evaluation's push runs.
 */
async function baselineSpans(
  db: Db,
  workspaceId: string,
  repositoryId: number,
  workflowPath: string,
  before: number,
): Promise<{ from: BaselineFrom; spans: Span[] }> {
  const recentRuns = (from: BaselineFrom) =>
    db
      .select({ id: runs.id, runAttempt: runs.runAttempt })
      .from(runs)
      .where(
        and(
          inWorkspace(workspaceId, runs.installationId),
          eq(runs.repositoryId, repositoryId),
          eq(runs.workflowPath, workflowPath),
          eq(runs.conclusion, "success"),
          from === "default_branch"
            ? and(
                sql`${runs.headBranch} = ${runs.defaultBranch}`,
                notInArray(runs.event, ["workflow_dispatch"]),
              )
            : eq(runs.event, "pull_request"),
          gte(runs.runStartedAt, new Date(before - BASELINE_DAYS * DAY_MS)),
          lt(runs.runStartedAt, new Date(before)),
        ),
      )
      .orderBy(desc(runs.runStartedAt))
      .limit(BASELINE_RUNS);

  let from: BaselineFrom = "default_branch";
  let recent = await recentRuns(from);

  if (recent.length === 0) {
    from = "pull_request";
    recent = await recentRuns(from);
  }

  if (recent.length === 0) return { from: "default_branch", spans: [] };

  const rows = await db
    .select({ ...jobColumns, runId: jobs.runId })
    .from(jobs)
    .where(
      and(
        eq(jobs.repositoryId, repositoryId),
        inArray(
          jobs.runId,
          recent.map((run) => run.id),
        ),
      ),
    );

  const attemptOf = new Map(recent.map((run) => [run.id, run.runAttempt]));

  const byRun = Map.groupBy(
    rows.filter((job) => attemptOf.get(job.runId) === job.runAttempt),
    (job) => job.runId,
  );

  return {
    from,
    spans: recent.flatMap((run) => {
      const runJobs = byRun.get(run.id) ?? [];
      const ms = spanMs(runJobs);

      return ms === null ? [] : [{ ms, jobs: runJobs.filter((job) => !isPick(job)) }];
    }),
  };
}

const isPick = (job: Pick<JobRow, "labels">) =>
  job.labels.some((label) => label.toLowerCase() === "kinhin-relay");

function splitOf(job: JobRow): Split | null {
  if (!job.startedAt || !job.completedAt) return null;
  const queued = job.queuedAt ?? job.startedAt;

  return {
    waitMs: Math.max(0, job.startedAt.getTime() - queued.getTime()),
    runMs: Math.max(0, job.completedAt.getTime() - job.startedAt.getTime()),
  };
}

function spanMs(rows: JobRow[]): number | null {
  const starts = rows.flatMap((job) => (job.queuedAt ?? job.startedAt)?.getTime() ?? []);
  const ends = rows.flatMap((job) => job.completedAt?.getTime() ?? []);

  if (starts.length === 0 || ends.length === 0) return null;

  return Math.max(...ends) - Math.min(...starts);
}

function runConclusion(rows: JobRow[]) {
  const conclusions = rows.map((job) => job.conclusion);

  if (conclusions.some((c) => c === "failure" || c === "timed_out")) return "failure";

  if (conclusions.some((c) => c === "cancelled")) return "cancelled";

  return "success";
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);

  return sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function medianSplit(splits: Split[]): Split | null {
  if (splits.length === 0) return null;

  return {
    waitMs: median(splits.map((split) => split.waitMs))!,
    runMs: median(splits.map((split) => split.runMs))!,
  };
}
