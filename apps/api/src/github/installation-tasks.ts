/**
 * Per-installation work the crons hand out: reading each account's Actions usage
 * (src/providers/minutes/actions-billing.ts), removing leftover pick runners in each org or repo
 * (src/routing/pick-sweep.ts), and, hourly, syncing each connected provider account (src/providers/connections/provider-sync.ts)
 * and working out each installation's signals (src/reports/signals.ts). The cron only lists the installations and queues one message each, so the
 * work spreads over consumer invocations and runs in parallel instead of in one invocation, one
 * installation after another, that grows with every org that connects.
 *
 * Most kinds record or log their own failures and the next cron run repeats them, so a message
 * that still throws is retried once and then dropped. A weekly digest or a new installation's run
 * history runs only once, so it gets ONE_OFF_ATTEMPTS tries with backoff (max_retries in
 * wrangler.jsonc), and one that uses them all opens a `lost` health issue for operators.
 */
import { pollAccount } from "../providers/minutes/actions-billing.ts";
import type { Env } from "../env.ts";
import { removeLeftoverRunnersIn } from "../routing/pick-sweep.ts";
import { syncConnection } from "../providers/connections/provider-sync.ts";
import type { InstallationTask } from "./installation-queue.ts";
import { createDb } from "../db/index.ts";
import { syncPullRequestPaths } from "../checks/pull-request-paths.ts";
import { rollUpSignals } from "../reports/signals.ts";
import { classifyJobTypes } from "../ai/job-type.ts";
import { type Outcome, recordOutcomes } from "../operator/health-issues.ts";
import { importRunHistory } from "../ingest/run-history.ts";
import { log } from "../log.ts";
import { retryDelaySeconds } from "../queue-retry.ts";
import { sendWeeklyDigest } from "../reports/weekly-digest.ts";

export function runInstallationTask(env: Env, task: InstallationTask): Promise<void> {
  switch (task.kind) {
    case "actions-usage":
      return pollAccount(env, task.account, new Date(task.at));
    case "pick-sweep":
      return removeLeftoverRunnersIn(env, task.installationId, task.scopes);
    case "provider-sync":
      return syncConnection(env, task.workspaceId, task.provider);
    case "signals":
      return signals(env, task.installationId);
    case "run-history":
      return importRunHistory(env, task.installationId);
    case "weekly-digest":
      return sendWeeklyDigest(env, task.workspaceId, task.from);
  }
}

// Pull request files first, so the rollup sees them. Failing to read them never holds it back.
async function signals(env: Env, installationId: number) {
  const db = createDb(env.DB);
  await syncPullRequestPaths(env, db, installationId).catch((error) =>
    log.warn("installation_task.pr_files_failed", "pull request files failed", {
      installationId,
      error,
    }),
  );
  await rollUpSignals(db, installationId);
  // Only while AI is on for the workspace, and never holding the signals back.
  await classifyJobTypes(env, installationId).catch((error) =>
    log.warn("installation_task.job_types_failed", "job types failed", { installationId, error }),
  );
}

/**
 * Handle one batch from the installation task queue. Its messages are separate accounts, so they
 * run together, and each is acked or retried on its own.
 */
export async function handleInstallationTaskBatch(
  batch: MessageBatch<InstallationTask>,
  env: Env,
): Promise<void> {
  const outcomes: Outcome[] = [];
  await Promise.all(
    batch.messages.map(async (msg) => {
      const issue = healthIssue(msg.body);
      // A task nothing repeats has a `lost` issue: it gets more tries, and only its last failure counts.
      const oneOff = issue?.kind === "lost";

      try {
        await runInstallationTask(env, msg.body);
        msg.ack();

        if (issue) outcomes.push(issue);
      } catch (error) {
        const lastTry = msg.attempts >= (oneOff ? ONE_OFF_ATTEMPTS : REPEATED_ATTEMPTS);

        if (issue && (lastTry || !oneOff)) outcomes.push({ ...issue, error });

        if (lastTry) {
          log.error("installation_task.dropped", "installation task dropped after its last try", {
            kind: msg.body.kind,
            attempts: msg.attempts,
            error,
          });
          msg.ack();

          return;
        }

        log.warn("installation_task.retrying", "installation task failed; retrying", {
          kind: msg.body.kind,
          attempts: msg.attempts,
          error,
        });
        msg.retry({ delaySeconds: oneOff ? retryDelaySeconds(msg.attempts) : 60 });
      }
    }),
  );
  // One round trip for the whole batch.
  await recordOutcomes(createDb(env.DB), outcomes);
}

// Tries for a task the next cron run repeats anyway.
const REPEATED_ATTEMPTS = 2;

// Tries for one that runs only once: with retryDelaySeconds' backoff, about a quarter of an hour.
// The queue's max_retries in wrangler.jsonc allows this many deliveries.
export const ONE_OFF_ATTEMPTS = 6;

// The health issue a task's failures count toward: one per kind and installation, or for a one-off
// task, a `lost` issue its next success clears. Usage polls are per billing account and already
// record their failure for the dashboard, so they're left out.
function healthIssue(task: InstallationTask): Omit<Outcome, "error"> | null {
  if (task.kind === "weekly-digest")
    return { key: `lost:weekly-digest:${task.workspaceId}`, kind: "lost" };

  if (task.kind === "run-history")
    return { key: `lost:run-history:${task.installationId}`, kind: "lost" };

  return "installationId" in task
    ? { key: `task:${task.kind}:${task.installationId}`, kind: "task" }
    : null;
}
