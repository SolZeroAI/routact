/**
 * Tells a workspace's owners and admins about problems in it: broken integrations, runners that
 * are offline, low on disk, gone from GitHub or failing jobs in setup, and jobs that couldn't be
 * routed. Each problem is a health issue (src/operator/health-issues.ts), so it's told once, then
 * reminded at most twice over the next week while it lasts, then quiet.
 *
 * Everything due for a workspace in one sweep goes out together: one email per person per kind
 * of email (PROBLEM_TYPES), each of which they can turn off for the workspace in Settings › Email
 * or from the email's unsubscribe link. Email is the only channel today; a channel like a Slack
 * or Discord webhook would take the same batches in sendWorkspaceAlerts.
 */
import type { WorkspaceProblem } from "@kinhin-relay/email";
import { inArray } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { sendEmail } from "../email.ts";
import type { Env } from "../env.ts";
import { type NotificationType, workspaceRecipients } from "../notifications.ts";
import type { HealthAlert, WorkspaceAlert } from "../operator/health-issues.ts";
import { integrationAlerts } from "../operator/integration-issues.ts";
import { machineAlerts } from "../operator/machine-issues.ts";
import { unsubscribeUrl } from "../unsubscribe.ts";
import { unroutableAlerts } from "./routing-issues.ts";
import { runnerAlerts } from "./runner-issues.ts";

/** The email setting each problem falls under. */
const PROBLEM_TYPES = {
  "app-suspended": "integration-problem",
  "provider-token": "integration-problem",
  "price-file": "integration-problem",
  "telemetry-paused": "integration-problem",
  "log-bucket-paused": "integration-problem",
  "github-minutes-unread": "integration-problem",
  "runner-offline": "runner-offline",
  "runner-low-disk": "runner-problem",
  "runner-removed": "runner-problem",
  "machine-unhealthy": "runner-problem",
  "jobs-unroutable": "routing-problem",
} as const satisfies Record<WorkspaceProblem["kind"], NotificationType>;

/** The health alert sweep's next step: tells each workspace what's due for it. */
export async function alertWorkspaces(env: Env, db: Db, alerts: HealthAlert[]) {
  const due = await Promise.all([
    integrationAlerts(db, alerts),
    machineAlerts(env, db, alerts),
    runnerAlerts(db, alerts),
    unroutableAlerts(alerts),
  ]);

  await sendWorkspaceAlerts(env, db, due.flat());
}

/** Sends each workspace its problems, one email per person per kind of email. */
async function sendWorkspaceAlerts(env: Env, db: Db, due: WorkspaceAlert[]) {
  if (!due.length) return;

  const batches = new Map<
    string,
    { workspaceId: string; type: NotificationType; alerts: WorkspaceAlert[] }
  >();

  for (const alert of due) {
    const type = PROBLEM_TYPES[alert.problem.kind];
    const key = `${alert.workspaceId}:${type}`;
    const batch = batches.get(key) ?? { workspaceId: alert.workspaceId, type, alerts: [] };
    batch.alerts.push(alert);
    batches.set(key, batch);
  }

  const ids = [...new Set(due.map((alert) => alert.workspaceId))];

  const workspaces = new Map(
    (
      await db
        .select({
          id: schema.workspace.id,
          name: schema.workspace.name,
          slug: schema.workspace.slug,
        })
        .from(schema.workspace)
        .where(inArray(schema.workspace.id, ids))
    ).map((workspace) => [workspace.id, workspace]),
  );

  await Promise.all(
    [...batches.values()].map(async ({ workspaceId, type, alerts }) => {
      const workspace = workspaces.get(workspaceId);

      if (!workspace) return;
      const recipients = await workspaceRecipients(db, workspaceId, type);
      await Promise.all(
        recipients.map(async ({ userId, email }) =>
          sendEmail(env, {
            to: email,
            template: "workspace-problem",
            context: {
              workspace: workspace.name,
              slug: workspace.slug,
              problems: alerts.map((alert) => alert.problem),
              reminder: alerts.every((alert) => alert.reminder),
              unsubscribeUrl: await unsubscribeUrl(env, userId, workspaceId, type),
            },
          }),
        ),
      );
    }),
  );
}
