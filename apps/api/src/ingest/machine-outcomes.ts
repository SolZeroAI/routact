// Tells a workspace's Router how each finished job on one of its machines went, so it can skip a
// machine whose jobs keep failing before they get going (src/routing/machine-health.ts).

import type { WebhookMessage } from "@kinhin-relay/github-webhooks";
import { and, eq, isNull } from "drizzle-orm";
import { schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { jobAnnotations } from "../github/actions-api.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { log } from "../log.ts";
import { diskFull, type MachineOutcome } from "../routing/machine-health.ts";

type JobMessage = Extract<WebhookMessage, { event: "workflow_job" }>;

/**
 * How a finished job went for its machine, or null when it says nothing (cancelled, skipped, or no
 * steps to tell). A failed job's annotations are read for a full disk, which fails jobs in any
 * step; otherwise only a job that ended in setup counts against the machine.
 */
export async function machineOutcome(
  message: JobMessage,
  annotations: () => Promise<string[]>,
): Promise<MachineOutcome | null> {
  const { conclusion, ranSteps } = message.job;

  if (conclusion === "success") return { passed: true };

  if (conclusion !== "failure" && conclusion !== "timed_out") return null;

  if (conclusion === "failure") {
    let messages: string[] = [];

    try {
      messages = await annotations();
    } catch (error) {
      log.warn("machine.health_not_recorded", "job annotations unavailable", {
        jobId: message.job.id,
        error,
      });
    }

    if (diskFull(messages)) return { passed: false, diskFull: true };
  }

  if (ranSteps === false) return { passed: false, diskFull: false };

  return ranSteps === true ? { passed: true } : null;
}

/**
 * On a job's `completed` webhook: when it ran on one of the workspace's machines (the one its
 * route chose, or a runner added from GitHub that took it by its labels), tells the Router how it
 * went. Never throws: the job's other bookkeeping is done by then.
 */
export async function noteMachineJob(
  env: Env,
  db: Db,
  message: JobMessage,
  workspaceId: string | null,
  routedMachineId: string | undefined,
): Promise<void> {
  if (message.action !== "completed" || !workspaceId || !message.installationId) return;
  const { installationId, job } = message;

  if (!job.runnerName) return;

  try {
    const machineId =
      routedMachineId ?? (await addedRunnerId(db, installationId, job.runnerId, job.labels));

    if (!machineId) return;

    const outcome = await machineOutcome(message, async () =>
      jobAnnotations(
        await appInstallationToken(env, installationId),
        message.repository.fullName,
        job.id,
      ),
    );

    if (outcome) await env.ROUTER.getByName(workspaceId).machineJobEnded(machineId, outcome);
  } catch (error) {
    log.warn("machine.health_not_recorded", "machine job outcome not recorded", {
      jobId: job.id,
      error,
    });
  }
}

// A runner added from GitHub that took a job naming its labels itself, with no relay, by the job's
// runner id. Only a self-hosted job can have run on one, so other jobs skip the read.
async function addedRunnerId(
  db: Db,
  installationId: number,
  runnerId: number | null | undefined,
  labels: string[],
) {
  if (!runnerId || !labels.some((label) => label.toLowerCase() === "self-hosted")) return null;
  const table = schema.machine;

  const [machine] = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.installationId, installationId),
        eq(table.githubRunnerId, runnerId),
        eq(table.source, "github"),
        isNull(table.revokedAt),
      ),
    )
    .limit(1);

  return machine?.id ?? null;
}
