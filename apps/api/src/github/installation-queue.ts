// The queue the crons hand per-installation work to (src/github/installation-tasks.ts runs it). A module
// of its own, so the modules that queue work don't import the one that runs it.
import type { UsageAccount } from "../providers/minutes/actions-billing.ts";
import type { Env } from "../env.ts";
import type { RunnerScope } from "./runners-api.ts";
import type { ProviderSyncTask } from "../providers/connections/provider-sync.ts";

export const INSTALLATION_TASK_QUEUE = "kinhin-relay-installation-tasks";

export type InstallationTask =
  | { kind: "actions-usage"; account: UsageAccount; at: string }
  // Every org or repo of one installation, so they share its token.
  | { kind: "pick-sweep"; installationId: number; scopes: RunnerScope[] }
  // One connected provider account's usage (src/providers/connections/provider-sync.ts), hourly and after connecting.
  | ProviderSyncTask
  // One installation's last days of signals (src/reports/signals.ts), hourly.
  | { kind: "signals"; installationId: number }
  // A new installation's recent runs, read from GitHub once (src/ingest/run-history.ts).
  | { kind: "run-history"; installationId: number }
  // One workspace's weekly CI digest for the week starting at `from` (src/reports/weekly-digest.ts).
  | { kind: "weekly-digest"; workspaceId: string; from: number };

// sendBatch takes at most 100 messages.
const SEND_BATCH = 100;

export async function enqueueInstallationTasks(env: Env, tasks: InstallationTask[]) {
  for (let i = 0; i < tasks.length; i += SEND_BATCH)
    await env.INSTALLATION_TASKS.sendBatch(
      tasks.slice(i, i + SEND_BATCH).map((body) => ({ body })),
    );
}
