/**
 * Queue consumer for GitHub webhooks. The ingress Worker (apps/webhooks) verifies each delivery and
 * sends a compact WebhookMessage to `kinhin-relay-github-webhooks`; this Worker processes it.
 *
 * Each message in a batch runs at the same time and is acked or retried on its own, so one
 * failing delivery never re-runs its batchmates. Retries back off exponentially (see queue-retry.ts), so the retry budget spans
 * about half an hour: long enough to roll back a bad API deploy before anything is dead-lettered.
 *
 * After max_retries a message moves to `kinhin-relay-github-webhooks-dlq`. The DLQ consumer archives
 * it to R2 (src/ingest/dead-letters.ts) and acks it only once the write succeeds; a failed write leaves it
 * unacked, so the DLQ retries it rather than losing it. `/admin/webhooks` lists and replays them.
 *
 * Delivery is at least once and unordered. A redelivery or a queue retry can repeat a message, and
 * `workflow_job` `queued` can arrive after `in_progress`, so processing must be idempotent and
 * keyed on the job's state, not on arrival order.
 */
import { sendUninstallEvent } from "../operator/product-events.ts";
import { usesKinhinRelay } from "../routing/labels.ts";
import { retryDelaySeconds } from "../queue-retry.ts";
import { WEBHOOK_DLQ, type WebhookMessage } from "@kinhin-relay/github-webhooks";
import { and, eq, isNull } from "drizzle-orm";
import { archiveDeadLetter, recordLastError } from "./dead-letters.ts";
import { createDb, type Db, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { forgetInstallation } from "../operator/admin-delete.ts";
import { pingUninstall, readUninstall } from "../operator/operator-pings.ts";
import { queueRunHistory } from "./run-history.ts";
import {
  ensureWorkspace,
  findInstallationAndWorkspace,
  upsertInstallation,
} from "../github/installations.ts";
import { type FinishedRun, recordJobTiming, withTimeout } from "./job-timings.ts";
import { lintTarget, startLintChecks } from "../checks/lint-check.ts";
import { recordWorkflowJob, setJobMachine } from "./jobs.ts";
import { noteMachineJob } from "./machine-outcomes.ts";
import { containerRunnerAllowed, usesContainerRunner } from "../routing/container-runner.ts";
import { recordPullRequest } from "./pull-requests.ts";
import { updateFailingTestsComment } from "../checks/failing-tests-comment.ts";
import { checkPullRequest } from "../checks/pull-request-checks.ts";
import {
  recordRepositoryEvent,
  removeRepositories,
  upsertRepositories,
} from "../github/repositories.ts";
import { recordInstaller } from "../github/memberships.ts";
import { recordSpendInstallation } from "../github/spend-app.ts";
import { recordWorkflowRun } from "../reports/runs.ts";
import { retryFailedRun } from "../routing/retries.ts";
import { routingLabelFromLabels } from "../github/github-runners.ts";
import { routeIdFromLabels, routeLabel } from "../routing/routing.ts";
import { pickedLabel, routedStep } from "../routing/route-decisions.ts";
import { strandedJobName } from "../routing/stranded-jobs.ts";
import { hostedProviderOf } from "@kinhin-relay/providers";
import { takeoverName } from "../routing/provider-takeover.ts";
import { exportJob, exportRun } from "../telemetry/export.ts";
import { traced } from "../tracing.ts";
import { errorMessage } from "../errors.ts";
import { log, logDispatch, withLogContext } from "../log.ts";
import type { Fields } from "@kinhin-relay/log";
import { advanceEvaluation, resumeWaitingEvaluations } from "../reports/evaluations.ts";
import { forgetGitHubTokens } from "../github/user-tokens.ts";

// The main consumer's max_retries in wrangler.jsonc. From this attempt on, a failure records its
// error so the dead letter can say why it failed.
export const MAX_RETRIES = 6;

/**
 * Handle one batch from the webhook queue or its DLQ. Never throws. The messages run side by side,
 * since processing never depends on arrival order, so a slow one doesn't hold up the pick events
 * behind it.
 */
export async function handleWebhookBatch(
  batch: MessageBatch<WebhookMessage>,
  env: Env,
): Promise<void> {
  const handle = batch.queue === WEBHOOK_DLQ ? deadLetter : processMessage;
  await Promise.all(batch.messages.map((msg) => handle(env, msg)));
}

// The Router step that sent a job that just finished, with its run time and billed minutes. Empty
// when no pick routed the job. Never throws: the job is already stored, and this is only the log.
async function routedMinutes(
  db: Db,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  finished: FinishedRun,
): Promise<Fields> {
  const { job, repository } = message;

  try {
    const step = await routedStep(db, {
      repositoryId: repository.id,
      runId: job.runId,
      runAttempt: job.runAttempt,
      labels: job.labels,
    });

    return step ? { routedStep: step, ...finished } : {};
  } catch {
    return {};
  }
}

const NOTABLE_RESULTS = new Set(["no_route", "no_machine", "ended"]);

// Process one delivery and ack it, or retry it with backoff. Either way it logs one
// `webhook.processed` line: the delivery's wide event, with what handled it and how it went.
function processMessage(env: Env, msg: Message<WebhookMessage>) {
  return withLogContext(webhookContext(msg), async () => {
    const startedAt = Date.now();
    const body = looseBody(msg);

    const fields = {
      app: body.app ?? "main",
      githubEvent: body.event,
      action: body.action,
      attempts: msg.attempts,
      lagMs: body.receivedAt ? startedAt - Date.parse(body.receivedAt) : undefined,
    };

    try {
      const outcome = await traced("webhook.process", webhookAttributes(msg), () =>
        processWebhook(env, msg.body, { retry: msg.attempts > 1 }),
      );

      msg.ack();
      // A job that asked for one of our routes but found none is processed, but worth a look.
      const write = NOTABLE_RESULTS.has(String(outcome.result)) ? log.warn : log.info;
      write("webhook.processed", "webhook processed", {
        ...fields,
        status: "processed",
        ...outcome,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      const delaySeconds = retryDelaySeconds(msg.attempts);
      log.warn("webhook.processed", "webhook processing failed; retrying", {
        ...fields,
        status: "retrying",
        delaySeconds,
        error,
        durationMs: Date.now() - startedAt,
      });

      if (msg.attempts >= MAX_RETRIES) {
        await recordLastError(env.DEAD_LETTERS, msg.body.deliveryId, {
          error: errorMessage(error),
          attempts: msg.attempts,
          at: new Date().toISOString(),
        });
      }

      msg.retry({ delaySeconds });
    }
  });
}

// Archive first, then ack. If the write fails the message stays on the DLQ and comes back with the
// same backoff (the DLQ consumer's max_retries is 10, about an hour and a half). Each failure logs the full
// message, so even one that runs out of retries can be replayed from Workers Logs.
function deadLetter(env: Env, msg: Message<WebhookMessage>) {
  return withLogContext(webhookContext(msg), async () => {
    try {
      const letter = await traced("webhook.dead_letter", webhookAttributes(msg), () =>
        archiveDeadLetter(env.DEAD_LETTERS, msg.body, msg.attempts),
      );

      log.error("webhook.dead_lettered", "webhook dead-lettered", {
        deadLetterId: letter.id,
        githubEvent: letter.event,
        action: letter.action,
        attempts: letter.attempts,
        lastError: letter.lastError,
      });
      msg.ack();
    } catch (error) {
      log.error("webhook.dead_letter_not_archived", "webhook dead letter not archived; retrying", {
        attempts: msg.attempts,
        error,
        message: msg.body,
      });
      msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
    }
  });
}

// A delivery's message, read loosely: a dead letter can be a message that never had the shape its
// event promises.
function looseBody(msg: Message<WebhookMessage>) {
  return (msg.body ?? {}) as {
    app?: string;
    event?: string;
    action?: string;
    deliveryId?: string;
    installationId?: number | null;
    receivedAt?: string;
    repository?: { fullName?: string };
    job?: { id?: number; runId?: number };
  };
}

// The ids every line about a delivery carries, so its lines can be found by delivery, repo, job or
// run. The delivery id is its request id too.
function webhookContext(msg: Message<WebhookMessage>) {
  const body = looseBody(msg);

  return {
    requestId: body.deliveryId,
    deliveryId: body.deliveryId,
    installationId: body.installationId ?? undefined,
    repo: body.repository?.fullName,
    jobId: body.job?.id,
    runId: body.job?.runId,
  };
}

// What a delivery's span is tagged with, to find it by delivery, repo, job or run.
function webhookAttributes(msg: Message<WebhookMessage>) {
  const body = looseBody(msg);

  return {
    "github.app": body.app ?? "main",
    "github.event": body.event,
    "github.action": body.action,
    "github.delivery_id": body.deliveryId,
    "github.installation_id": body.installationId,
    "github.repository": body.repository?.fullName,
    "github.job_id": body.job?.id,
    "github.run_id": body.job?.runId,
    "queue.attempts": msg.attempts,
    "webhook.lag_ms": body.receivedAt ? Date.now() - Date.parse(body.receivedAt) : undefined,
  };
}

/**
 * Do the work for one delivery. Throw to retry. Returns what handled it, for the delivery's
 * `webhook.processed` line.
 */
export async function processWebhook(
  env: Env,
  message: WebhookMessage,
  // A delivery tried before, which may have been overtaken by the job's later events.
  { retry = false } = {},
): Promise<Fields> {
  // The Kinhin Relay Checks App (lint check runs) has its own installations and credentials, so its
  // deliveries never take the main App's paths below.
  // The Kinhin Relay Spend App (org billing) only sends installation events, which say which
  // accounts installed it.
  if (message.app === "spend") {
    if (message.event === "installation") await recordSpendInstallation(createDb(env.DB), message);

    return { handler: "spend_app" };
  }

  if (message.app === "checks") {
    const target = lintTarget(message);

    // Throws to retry: check runs that never open leave the pull request without its lint.
    if (target) await startLintChecks(env, target);

    return { handler: "checks_app", lint: target !== null };
  }

  switch (message.event) {
    case "workflow_job": {
      // A job that asks for Kinhin Relay (`runs-on: kinhin-relay`) is a pick: it routes its run. The
      // run's other jobs are stored for the Activity page (they ran where the pick sent them), and
      // every other job the App sees is some other runner's, so recordWorkflowJob drops it.
      const isPick = usesKinhinRelay(message.job.labels);
      const db = createDb(env.DB);

      // Read once here instead of by each step below.
      const lookup = message.installationId
        ? await findInstallationAndWorkspace(db, message.installationId)
        : { installation: null, workspaceId: null };

      // A job that hit its timeout-minutes comes as cancelled: stored as timed out, it reads as the
      // failure it is everywhere the job shows.
      message = await withTimeout(env, db, message, lookup);

      // Every job's timing, ours or not, goes to job_timing too: the Runs page shows it while it
      // runs, and the usage report once it finishes. The writes touch separate tables, so they run
      // together.
      // A finished job's spans go out alongside, for workspaces that export traces (Settings →
      // Telemetry). The export never throws.
      const [, finished] = await Promise.all([
        recordWorkflowJob(db, message, isPick, lookup),
        recordJobTiming(db, message, lookup),
        exportJob(env, db, message),
      ]);

      // A routed job's minutes, once, for the Relay overview dashboard's job minutes chart.
      const routed = finished ? await routedMinutes(db, message, finished) : {};

      const job = {
        workspaceId: lookup.workspaceId ?? undefined,
        jobName: message.job.name,
        workflow: message.job.workflowName,
        runAttempt: message.job.runAttempt,
        runnerName: message.job.runnerName ?? undefined,
        conclusion: message.job.conclusion ?? undefined,
      };

      const fields = await routeJob(env, message, lookup.workspaceId, isPick, retry);
      // A finished job on one of the workspace's machines says whether the machine is healthy.
      await noteMachineJob(
        env,
        db,
        message,
        lookup.workspaceId,
        fields.machineId as string | undefined,
      );

      return { ...job, ...routed, ...fields };
    }

    case "workflow_run":
      // The run's title, trigger and status, for the Runs page.
      const db = createDb(env.DB);
      // And a finished run's root span, for workspaces that export traces.
      await Promise.all([recordWorkflowRun(db, message), exportRun(env, db, message)]);
      // A failed run whose runner failed one of its routed jobs gets one more go.
      // And its failing tests go in the pull request's comment, which never throws.
      await Promise.all([retryFailedRun(env, message), updateFailingTestsComment(env, message)]);
      // An evaluation's attempt finished: start the next one, or finish it. A push that ran a
      // waiting evaluation's workflow may have added workflow_dispatch: try it again.
      await Promise.all([
        advanceEvaluation(env, db, message),
        resumeWaitingEvaluations(env, db, message),
      ]);

      return { handler: "workflow_run" };
    case "installation":
    case "installation_repositories":
      await recordInstallation(env, message);

      return { handler: "installation" };
    case "repository":
      if (message.installationId) {
        await recordRepositoryEvent(
          createDb(env.DB),
          message.installationId,
          message.action,
          message.repository,
          new Date(message.receivedAt),
        );
      }

      return { handler: "repository" };
    case "github_app_authorization": {
      // Their tokens no longer work: forget them, so reads that need them ask for a new sign-in.
      const forgotten = await forgetGitHubTokens(createDb(env.DB), message.senderId);
      log.info("github.authorization_revoked", "GitHub App authorization revoked", {
        githubUserId: message.senderId,
        forgotten,
      });

      return { handler: "authorization_revoked" };
    }

    case "pull_request":
      // When it opened and merged, for the Usage page's Pull requests table. Throws to retry: a
      // check run that never posts leaves the PR without its check.
      await Promise.all([
        recordPullRequest(createDb(env.DB), message),
        checkPullRequest(env, message),
      ]);

      return { handler: "pull_request" };
  }

  return { handler: "ignored" };
}

// Hands a job to whatever follows it: the route its pick made, an added runner it was sent to, a
// container, a hosted provider's takeover, or a PickRunner for a pick. Returns what handled it.
async function routeJob(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  workspaceId: string | null,
  isPick: boolean,
  retry: boolean,
): Promise<Fields> {
  // A job on a route's `rr-<id>` label: the run's pick chose a machine for it.
  const routeId = routeIdFromLabels(message.job.labels);

  if (routeId) return dispatchRoute(env, message, routeId, workspaceId, retry);
  // A job on an added runner's label: the pick may have chosen that runner for it.
  const routingLabel = routingLabelFromLabels(message.job.labels);

  if (routingLabel) return trackRunnerJob(env, message, routingLabel);

  // A job that runs in a container: boot one for it on `queued`.
  if (usesContainerRunner(message.job.labels)) return startContainerRunner(env, message);

  if (!isPick) return watchProviderJob(env, message, workspaceId);

  // On `queued`, wake a PickRunner for the job, which answers it with the Router's route.
  if (message.action === "queued" && message.installationId) {
    await env.PICK_RUNNER.getByName(String(message.job.id)).start({
      jobId: message.job.id,
      installationId: message.installationId,
      repo: message.repository.fullName,
      ...queuedAtOf(message.job.createdAt),
      ...(workspaceId ? { workspaceId } : {}),
    });
  }

  return { handler: "pick", labels: message.job.labels };
}

// A job the run's pick sent to a hosted provider's label: on `queued`, a ProviderTakeover checks a
// minute later that the provider picked it up, and moves it if not (src/routing/provider-takeover.ts).
// Jobs that name a provider's label themselves, with no relay, are left alone.
async function watchProviderJob(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  workspaceId: string | null,
): Promise<Fields> {
  const handled = { handler: "provider_job", watched: false };
  const { job, repository, installationId } = message;

  if (message.action !== "queued" || !installationId || !workspaceId || job.labels.length !== 1)
    return handled;
  const [label] = job.labels;
  const key = hostedProviderOf(label);

  if (!key) return handled;
  const db = createDb(env.DB);

  if (!(await pickedLabel(db, { repositoryId: repository.id, runId: job.runId, label })))
    return { ...handled, provider: key };
  const queuedAt = Date.parse(job.createdAt);
  await env.PROVIDER_TAKEOVER.getByName(takeoverName(job.id)).start({
    jobId: job.id,
    jobName: job.name,
    workflow: job.workflowName,
    installationId,
    workspaceId,
    repo: repository.fullName,
    repositoryId: repository.id,
    runId: job.runId,
    runAttempt: job.runAttempt,
    key,
    label,
    queuedAt: Number.isFinite(queuedAt) ? queuedAt : Date.parse(message.receivedAt),
  });

  return { ...handled, provider: key, watched: true };
}

// Hands a queued route job to the route's machine. The Router only gives the route to a job from
// the same repo and run as the pick that made it, so another repo can't borrow a machine by
// copying a label; anything else gets nothing and stays queued. Other actions only follow the job.
// Either way, the job's Activity row learns which machine the route chose.
async function dispatchRoute(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  routeId: string,
  workspaceId: string | null,
  retry: boolean,
): Promise<Fields> {
  const handled = { handler: "route_job", routeId };

  if (!message.installationId) return handled;
  const db = createDb(env.DB);

  const job = {
    jobId: message.job.id,
    repositoryId: message.repository.id,
    runId: message.job.runId,
  };

  if (!workspaceId) return { ...handled, result: "no_route" };
  const router = env.ROUTER.getByName(workspaceId);

  if (message.action !== "queued") {
    const [machineId] = await Promise.all([
      router.machineFor(routeId, job),
      // A job that ended while it waited for a machine, such as a cancelled run, leaves the line.
      message.action === "completed" && router.dropWaiting(routeId, job),
    ]);

    if (machineId) await setJobMachine(db, message.job.id, machineId);

    return { ...handled, machineId: machineId ?? undefined };
  }

  // A retried `queued` whose job has since ended (cancelled while GitHub refused runners, say)
  // needs no runner.
  if (retry && (await jobEnded(db, message.job.id))) return { ...handled, result: "job_ended" };

  // A re-run of failed jobs comes back on the earlier attempt's label: the Router routes it again.
  const route =
    (await router.claim(routeId, job)) ??
    (await router.reroute(routeId, {
      ...job,
      runAttempt: message.job.runAttempt,
      workspaceId,
      installationId: message.installationId,
      repo: message.repository.fullName,
    }));

  // Waiting for a machine slot: the Router sends it once a machine has room.
  if (route === "waiting") return { ...handled, result: "waiting" };

  if (!route) {
    // Nothing will ever take a job on a label our relay made for this very run (a re-run the
    // Router can't route again, #661): end it with the reason instead of leaving it queued for
    // GitHub's 24 hours. A label copied by hand or from another run isn't ours to end.
    const ours = await pickedLabel(db, {
      repositoryId: message.repository.id,
      runId: message.job.runId,
      label: routeLabel(routeId),
    });

    if (!ours) return { ...handled, result: "no_route" };
    await env.STRANDED_JOB.getByName(strandedJobName(routeId, message.job.id)).start({
      routeId,
      jobId: message.job.id,
      installationId: message.installationId,
      repo: message.repository.fullName,
      reason: "not_routable",
    });

    return { ...handled, result: "ended", reason: "not_routable" };
  }

  await setJobMachine(db, message.job.id, route.machineId);
  const startedAt = Date.now();
  const result = await env.MACHINE_LINK.getByName(route.machineId).run({ route, workspaceId });
  logDispatch({
    source: "webhook",
    result,
    routeId,
    machineId: route.machineId,
    workspaceId,
    sendMs: Date.now() - startedAt,
  });

  // The machine went offline after the pick chose it: the job goes back in line for another.
  if (result === "offline") await router.requeue(route.id);

  return { ...handled, result, machineId: route.machineId };
}

// Whether a later delivery stored the job as completed. Stored status never moves backwards.
async function jobEnded(db: Db, jobId: number) {
  const [row] = await db
    .select({ status: schema.workflowJob.status })
    .from(schema.workflowJob)
    .where(eq(schema.workflowJob.id, jobId))
    .limit(1);

  return row?.status === "completed";
}

// Follows a job on a runner added from GitHub. GitHub delivers it to the runner itself, so there is
// nothing to hand off: `queued` claims the route the pick made (same repo and run), and a later
// action ends it once the job started, since the runner's own busy status covers it from then on.
// Either way, the job's Activity row learns which machine ran it. A job that asked for the label
// by hand, with no route, runs all the same; it just isn't ours to track.
async function trackRunnerJob(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
  routingLabel: string,
): Promise<Fields> {
  const handled = { handler: "runner_job", routingLabel };
  const db = createDb(env.DB);

  const [machine] = await db
    .select({ id: schema.machine.id, workspaceId: schema.machine.workspaceId })
    .from(schema.machine)
    .where(and(eq(schema.machine.routingLabel, routingLabel), isNull(schema.machine.revokedAt)))
    .limit(1);

  // Only adopted GitHub runners carry a routing label, and each belongs to one workspace.
  if (!machine?.workspaceId) return { ...handled, result: "no_machine" };

  const job = {
    jobId: message.job.id,
    repositoryId: message.repository.id,
    runId: message.job.runId,
  };

  const router = env.ROUTER.getByName(machine.workspaceId);

  const route =
    message.action === "queued"
      ? await router.claimRunner(machine.id, job)
      : await router.releaseRunnerJob(machine.id, job);

  if (route) await setJobMachine(db, message.job.id, machine.id);

  return { ...handled, result: route ? "tracked" : "no_route", machineId: machine.id };
}

// Keeps github_installation, its workspace, and the repos it can see in step with GitHub so the
// dashboard shows each org's real status. Every action carries the installation's current state,
// so a repeat is harmless, and upsertInstallation drops anything older than what the row holds
// (the queue is unordered and retries). Any action other than `deleted` makes the installation's
// workspace if the Setup URL hasn't yet (#316). `deleted` deletes the workspace and everything
// under it, then the row; its repos go with it (ON DELETE CASCADE). A stale event landing after
// that recreates both, empty, which the next `deleted` or an operator delete clears.
async function recordInstallation(
  env: Env,
  message: Extract<WebhookMessage, { event: "installation" | "installation_repositories" }>,
) {
  const db = createDb(env.DB);

  // Uses installationId, not the summary, so a message from an ingress that predates the summary
  // still removes the org.
  if (message.event === "installation" && message.action === "deleted") {
    if (message.installationId) {
      // Read once, before the delete, for the Slack ping and the PostHog event. Never throws.
      const uninstall = await readUninstall(env, db, message.installationId).catch((error) => {
        log.error("operator.uninstall_ping_failed", "uninstall not read", { error });

        return null;
      });

      if (uninstall) {
        await pingUninstall(env, uninstall);
        await sendUninstallEvent(env, uninstall);
      }

      await forgetInstallation(env, db, message.installationId);
    }

    return;
  }

  const installation = message.installation;

  if (!installation) return;
  const observedAt = new Date(message.receivedAt);
  await upsertInstallation(
    db,
    {
      id: installation.id,
      account: installation.account,
      repository_selection: installation.repositorySelection,
      suspended_at: installation.suspendedAt,
      permissions: installation.permissions,
    },
    observedAt,
  );
  await ensureWorkspace(db, installation.id);

  // Whoever installed the App owns its workspace (#317).
  if (message.event === "installation" && message.action === "created" && message.senderId)
    await recordInstaller(db, installation.id, message.senderId);

  // `created` lists every repo the installation can see; other actions carry none.
  if (message.event === "installation") {
    await upsertRepositories(db, installation.id, message.repositories, observedAt);

    // A new workspace's recent runs, so it has history to evaluate providers against.
    if (message.action === "created") await queueRunHistory(env, db, installation.id);

    return;
  }

  await upsertRepositories(db, installation.id, message.added, observedAt);
  await removeRepositories(db, installation.id, message.removed, observedAt);
}

// Starts a ContainerRunner for a queued `runs-on: kinhin-relay-container` job from an allowed org.
async function startContainerRunner(
  env: Env,
  message: Extract<WebhookMessage, { event: "workflow_job" }>,
): Promise<Fields> {
  const org = message.repository.fullName.split("/")[0];
  const allowed = containerRunnerAllowed(env.CONTAINER_RUNNER_ORGS, org);
  const handled = { handler: "container_job", allowed };

  if (message.action !== "queued" || !message.installationId || !allowed) return handled;
  await env.CONTAINER_RUNNER.getByName(String(message.job.id)).start({
    jobId: message.job.id,
    installationId: message.installationId,
    repo: message.repository.fullName,
  });

  return handled;
}

// When GitHub queued a job, for the pick's queued-age fields. Nothing when GitHub sent no date.
function queuedAtOf(createdAt: string | null | undefined) {
  const at = createdAt ? Date.parse(createdAt) : NaN;

  return Number.isFinite(at) ? { queuedAt: at } : {};
}
