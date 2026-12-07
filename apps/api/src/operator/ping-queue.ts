/**
 * The operator-pings queue's messages, and how the code that writes a ping's row hands it over. A
 * message names only what happened; the consumer (handleOperatorPingBatch in operator-pings.ts)
 * reads the row back, leaves out our own and test accounts, and posts to Slack. Its own module so
 * the write sites (activity log, picks, installs, evaluations) don't import the pings' queries.
 */
import { env } from "cloudflare:workers";
import type { Env } from "../env.ts";
import { log } from "../log.ts";

export const OPERATOR_PINGS_QUEUE = "kinhin-relay-operator-pings";

export type OperatorPingMessage =
  | { kind: "signup"; userId: string }
  | { kind: "install"; workspaceId: string }
  // A machine arrived in the workspace, or a run went to a machine there: the consumer pings only
  // the workspace's first.
  | { kind: "first_machine"; workspaceId: string }
  | { kind: "first_machine_run"; workspaceId: string }
  // A run went to a cloud provider other than GitHub (Blacksmith, Boat and so on): the consumer
  // pings only the workspace's first run on each provider.
  | { kind: "first_cloud_run"; workspaceId: string; provider: string }
  | { kind: "mac_app"; userId: string }
  | { kind: "evaluation"; evaluationId: string }
  // Already written, for an uninstall: its workspace is gone by the time the consumer runs.
  | { kind: "text"; text: string };

/**
 * Queues a ping. Never throws, so a queue hiccup can't fail the signup, pick or install that
 * called it; a ping that can't be queued is logged and skipped. Does nothing where the Worker has
 * no queue binding (tests).
 */
export async function enqueueOperatorPing(message: OperatorPingMessage) {
  const queue = ((env ?? {}) as Partial<Env>).OPERATOR_PINGS;

  if (!queue) return;

  try {
    await queue.send(message);
  } catch (error) {
    log.error("operator.ping_not_queued", "operator ping not queued", {
      kind: message.kind,
      error,
    });
  }
}
