/**
 * Jobs that keep finding no runner they can use. The 15-minute cron counts each workspace's relays
 * that couldn't route in the last hour (`job.unroutable` events) and keeps one health issue per
 * workspace while there are UNROUTABLE_THRESHOLD or more (src/operator/health-issues.ts). The
 * health alert sweep tells its owners and admins (src/alerts/workspace-alerts.ts), who can see why
 * on the Router page's "Couldn't route" card (src/reports/unroutable.ts).
 *
 * A paused GitHub App fails every relay too, but it has its own email
 * (src/operator/integration-issues.ts), so those relays don't count here.
 */
import { and, eq, gte } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { HOUR_MS } from "../time.ts";
import { leadReason } from "../reports/unroutable.ts";
import { type HealthAlert, recordSweep, type WorkspaceAlert } from "../operator/health-issues.ts";

/** Relays that couldn't route in the last hour before anyone hears. */
const UNROUTABLE_THRESHOLD = 3;

const PREFIX = "unroutable:";

/** Each workspace's relays that couldn't route since `from`, leaving out a paused App's. */
async function unroutableCounts(db: Db, from: Date) {
  const event = schema.activityEvent;

  const rows = await db
    .select({ workspaceId: event.workspaceId, data: event.data })
    .from(event)
    .where(and(eq(event.type, "job.unroutable"), gte(event.occurredAt, from)));

  const counts = new Map<string, number>();

  for (const { workspaceId, data } of rows) {
    const reason = leadReason(data);

    if (!reason || reason.reason === "install_suspended") continue;
    counts.set(workspaceId, (counts.get(workspaceId) ?? 0) + 1);
  }

  return counts;
}

/** The 15-minute check: opens or keeps an issue per workspace over the threshold, clears the rest. */
export async function sweepUnroutable(db: Db, now = new Date()) {
  const counts = await unroutableCounts(db, new Date(now.getTime() - HOUR_MS));

  const failing = [...counts]
    .filter(([, count]) => count >= UNROUTABLE_THRESHOLD)
    .map(([workspaceId, count]) => ({
      key: PREFIX + workspaceId,
      kind: "unroutable" as const,
      error: String(count),
    }));

  await recordSweep(db, ["unroutable"], failing, new Set(), now);
}

/** The unroutable-jobs problems due to be told (from sendHealthAlerts). */
export function unroutableAlerts(alerts: HealthAlert[]): WorkspaceAlert[] {
  return alerts.flatMap((alert) =>
    alert.kind === "unroutable" && alert.state === "failing"
      ? [
          {
            workspaceId: alert.key.slice(PREFIX.length),
            reminder: alert.reminder,
            problem: { kind: "jobs-unroutable" as const, count: Number(alert.error) || 0 },
          },
        ]
      : [],
  );
}
