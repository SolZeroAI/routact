/**
 * Sends the product funnel to PostHog from the server: signups, App installs, machines connected,
 * jobs routed or not, settings changes, members joining and agents connecting. The browser can miss these (a tab closed mid-install, a machine connected from
 * the CLI, a job routed while nobody was looking), so they come from D1 instead. The dashboard
 * (apps/web/src/lib/analytics.ts) identifies people by the same user id, so these join the
 * site and dashboard events in one funnel.
 *
 * Like the operator pings (src/operator/operator-pings.ts), the 15-minute cron reads what happened in the
 * window that just ended and sends it in one batch, each event at the time it happened. Nothing is
 * stored, so a skipped cron run skips its window. Our own workspaces and operators, and the test
 * accounts in OPERATOR_PINGS_IGNORE_GITHUB_IDS, are left out the same way. Does nothing without
 * POSTHOG_TOKEN.
 *
 * Events carry ids, enums and counts, never names: no person, workspace, repo, workflow or machine
 * names. Someone who turned analytics off (user.analytics_off_at) never appears under their own id:
 * their part in a workspace's event goes to the workspace instead, and their signup isn't sent.
 */
import type { ActivityEvent } from "@kinhin-relay/activity";
import { and, eq, gte, inArray, isNotNull, like, lt, or, sql } from "drizzle-orm";
import { type Db, createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import {
  loadExclusions,
  PING_WINDOW_MS,
  parseGithubIds,
  type Uninstall,
} from "./operator-pings.ts";
import { log } from "../log.ts";

const POSTHOG_BATCH_URL = "https://us.i.posthog.com/batch/";
const MACHINE_ARRIVALS = ["machine.enrolled", "machine.connected"];

export type ProductEvent = {
  event: string;
  distinct_id: string;
  timestamp: string;
  properties: Record<string, unknown>;
};

/**
 * The id for events about a workspace rather than a person. These events keep a person profile
 * (one per workspace): PostHog drops the group from personless events, so without one a job routed
 * to GitHub would belong to no workspace.
 */
const workspaceActor = (workspaceId: string) => `workspace:${workspaceId}`;

/**
 * The properties every server event carries, putting it in its workspace's group. None is
 * personless (`$process_person_profile: false`): PostHog drops the group from personless events,
 * and discards a personless `$groupidentify` outright.
 */
function base(workspaceId: string | null) {
  return {
    app: "api",
    ...(workspaceId ? { $groups: { workspace: workspaceId } } : {}),
  };
}

/** The product events for what happened in [since, until), oldest first. */
export async function collectProductEvents(
  db: Db,
  since: Date,
  until: Date,
  ignoredGithubIds: number[] = [],
): Promise<ProductEvent[]> {
  const [{ ours, testUsers }, off] = await Promise.all([
    loadExclusions(db, ignoredGithubIds),
    optedOut(db),
  ]);

  // A person's own id, or null for someone who turned analytics off (or a test account).
  const person = (id: string | null | undefined) =>
    id && !off.has(id) && !testUsers.has(id) ? id : null;

  const events: ProductEvent[] = [];

  const signups = await db
    .select({ id: schema.user.id, createdAt: schema.user.createdAt })
    .from(schema.user)
    .where(and(gte(schema.user.createdAt, since), lt(schema.user.createdAt, until)));

  for (const user of signups) {
    if (!person(user.id)) continue;
    events.push({
      event: "signed_up",
      distinct_id: user.id,
      timestamp: user.createdAt.toISOString(),
      properties: base(null),
    });
  }

  // App installs, credited to whoever installed it when they've signed in to Kinhin Relay.
  const installer = sql<
    string | null
  >`(select ${schema.account.userId} from ${schema.account} where ${schema.account.providerId} = 'github' and ${schema.account.accountId} = cast(github_installation.installer_github_id as text) limit 1)`;

  const installs = await db
    .select({
      id: schema.workspace.id,
      createdAt: schema.workspace.createdAt,
      accountType: schema.githubInstallation.accountType,
      selection: schema.githubInstallation.repositorySelection,
      installer,
    })
    .from(schema.workspace)
    .innerJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(and(gte(schema.workspace.createdAt, since), lt(schema.workspace.createdAt, until)));

  for (const install of installs) {
    if (ours.has(install.id)) continue;
    const timestamp = install.createdAt.toISOString();
    const accountType = install.accountType === "Organization" ? "organization" : "personal";
    events.push({
      event: "$groupidentify",
      distinct_id: workspaceActor(install.id),
      timestamp,
      properties: {
        ...base(null),
        $group_type: "workspace",
        $group_key: install.id,
        $group_set: { account_type: accountType },
      },
    });
    events.push({
      event: "github_app_installed",
      distinct_id: person(install.installer) ?? workspaceActor(install.id),
      timestamp,
      properties: {
        ...base(install.id),
        account_type: accountType,
        repository_selection: install.selection,
      },
    });
  }

  // A machine's first arrival in a workspace: enrolled with `kinhin-relay connect`, or a GitHub
  // self-hosted runner seen for the first time. Reconnects aren't events.
  const activity = schema.activityEvent;

  const arrivals = await db
    .select({
      id: activity.id,
      workspaceId: activity.workspaceId,
      machineId: activity.machineId,
      occurredAt: activity.occurredAt,
      owner: schema.machine.userId,
      os: schema.machine.os,
      arch: schema.machine.arch,
      deviceModel: schema.machine.deviceModel,
      source: schema.machine.source,
    })
    .from(activity)
    .leftJoin(schema.machine, eq(schema.machine.id, activity.machineId))
    .where(
      and(
        inArray(activity.type, MACHINE_ARRIVALS),
        gte(activity.occurredAt, since),
        lt(activity.occurredAt, until),
      ),
    )
    .orderBy(activity.id);

  const seen = new Set<string>();

  for (const arrival of arrivals) {
    if (!arrival.machineId || ours.has(arrival.workspaceId)) continue;
    const key = `${arrival.workspaceId}/${arrival.machineId}`;

    if (seen.has(key)) continue;
    seen.add(key);

    const [before] = await db
      .select({ id: activity.id })
      .from(activity)
      .where(
        and(
          eq(activity.workspaceId, arrival.workspaceId),
          eq(activity.machineId, arrival.machineId),
          inArray(activity.type, MACHINE_ARRIVALS),
          lt(activity.id, arrival.id),
        ),
      )
      .limit(1);

    if (before) continue;
    events.push({
      event: "machine_connected",
      distinct_id: person(arrival.owner) ?? workspaceActor(arrival.workspaceId),
      timestamp: arrival.occurredAt.toISOString(),
      properties: {
        ...base(arrival.workspaceId),
        machine_id: arrival.machineId,
        source: arrival.source,
        os: arrival.os,
        arch: arrival.arch,
        device_model: arrival.deviceModel,
      },
    });
  }

  // Every routing decision: which step of the runner order took the job.
  const decisions = schema.routeDecision;

  // A job on a machine is credited to the machine's owner, so the per-person funnel reaches its
  // last step without group analytics. The job may not have a machine yet at the window's edge;
  // then it's whoever started the run, when they've signed in. Other jobs belong to the workspace.
  const machineOwner = sql<
    string | null
  >`(select m.user_id from workflow_job j inner join machine m on m.id = j.machine_id where j.repository_id = route_decision.repository_id and j.run_id = route_decision.run_id limit 1)`;

  const starter = sql<
    string | null
  >`(select a.user_id from account a where a.provider_id = 'github' and a.account_id = cast(route_decision.started_by_id as text) limit 1)`;

  const routed = await db
    .select({
      workspaceId: decisions.workspaceId,
      step: decisions.step,
      createdAt: decisions.createdAt,
      machineOwner,
      starter,
    })
    .from(decisions)
    .where(and(gte(decisions.createdAt, since), lt(decisions.createdAt, until)))
    .orderBy(decisions.id);

  for (const decision of routed) {
    if (ours.has(decision.workspaceId)) continue;

    const who =
      decision.step === "machine" ? person(decision.machineOwner ?? decision.starter) : null;

    events.push({
      event: "job_routed",
      distinct_id: who ?? workspaceActor(decision.workspaceId),
      timestamp: decision.createdAt.toISOString(),
      properties: { ...base(decision.workspaceId), step: decision.step ?? "none" },
    });
  }

  // Settings changes, members joining, jobs that couldn't route and retries: from the Activity log.
  const logged = await db
    .select({
      workspaceId: activity.workspaceId,
      type: activity.type,
      actor: activity.actorUserId,
      data: activity.data,
      occurredAt: activity.occurredAt,
    })
    .from(activity)
    .where(
      and(
        or(like(activity.type, "settings.%"), inArray(activity.type, ACTIVITY_EVENTS)),
        gte(activity.occurredAt, since),
        lt(activity.occurredAt, until),
      ),
    )
    .orderBy(activity.id);

  for (const row of logged) {
    if (ours.has(row.workspaceId)) continue;
    const event = activityProductEvent({ type: row.type, data: row.data } as ActivityEvent);

    if (!event) continue;
    events.push({
      event: event.name,
      distinct_id: person(row.actor) ?? workspaceActor(row.workspaceId),
      timestamp: row.occurredAt.toISOString(),
      properties: { ...base(row.workspaceId), ...event.properties },
    });
  }

  // Agents connecting through the MCP server: one event per consent, with the agent's app name as
  // it registered itself (such as "Claude Code"), in the first workspace it was granted.
  const consents = await db
    .select({
      userId: schema.oauthConsent.userId,
      createdAt: schema.oauthConsent.createdAt,
      client: schema.oauthClient.name,
      workspaceId: sql<
        string | null
      >`(select w.workspace_id from agent_grant_workspace w where w.grant_id = ${schema.oauthConsent.referenceId} limit 1)`,
    })
    .from(schema.oauthConsent)
    .leftJoin(schema.oauthClient, eq(schema.oauthClient.clientId, schema.oauthConsent.clientId))
    .where(
      and(
        isNotNull(schema.oauthConsent.createdAt),
        gte(schema.oauthConsent.createdAt, since),
        lt(schema.oauthConsent.createdAt, until),
      ),
    );

  for (const consent of consents) {
    const who = person(consent.userId);

    if (!who || (consent.workspaceId && ours.has(consent.workspaceId))) continue;
    events.push({
      event: "agent_connected",
      distinct_id: who,
      timestamp: consent.createdAt!.toISOString(),
      properties: { ...base(consent.workspaceId), client: clientName(consent.client) },
    });
  }

  return events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

// The Activity types, besides settings.*, that become product events (activityProductEvent).
const ACTIVITY_EVENTS = ["member.joined", "job.unroutable", "job.retried"];

/** An agent's registered app name, trimmed: it's free text the agent chose. */
const clientName = (name: string | null) => name?.trim().slice(0, 40) || "unknown";

/**
 * The product event for an Activity log row, or null for a type that isn't one. Only ids, enums
 * and counts make it across: never the repo, workflow, job or member names the row holds.
 */
export function activityProductEvent(
  row: ActivityEvent,
): { name: string; properties: Record<string, unknown> } | null {
  switch (row.type) {
    case "settings.runner_order":
      return {
        name: "runner_order_changed",
        properties: {
          ...via(row.data),
          scope: row.data.repository ? "repo" : "workspace",
          action: "set",
          steps: row.data.steps.length,
          providers: row.data.steps.map((step) => step.key),
        },
      };
    case "settings.runner_order_removed":
      return {
        name: "runner_order_changed",
        properties: { ...via(row.data), scope: "repo", action: "reset" },
      };
    case "settings.agent_writes":
      return {
        name: "agent_writes_allowed",
        properties: { on: row.data.enabled, client: clientName(row.data.client) },
      };
    case "member.joined":
      return { name: "member_joined", properties: { role: row.data.role } };
    case "job.unroutable":
      return {
        name: "job_unroutable",
        properties: {
          // The pick stopped before the runner order, e.g. Kinhin Relay can't see the repo.
          before_order: row.data.walk === null,
          skip_reasons: [...new Set(row.data.walk?.skipped.map((skip) => skip.reason) ?? [])],
        },
      };
    case "job.retried":
      return { name: "job_retried", properties: { kind: row.data.kind, runner: row.data.runner } };
    default:
      if (!row.type.startsWith("settings.")) return null;

      return {
        name: "setting_changed",
        properties: {
          ...via(row.data as { via?: string; agent?: string }),
          setting: row.type.slice("settings.".length),
        },
      };
  }
}

/** Whether a change came from the dashboard or an agent, and which agent app. */
function via(data: { via?: string; agent?: string }) {
  return { via: data.via ?? "dashboard", ...(data.agent && { agent: clientName(data.agent) }) };
}

/** Everyone who turned analytics off, or is an operator, by user id. */
async function optedOut(db: Db): Promise<Set<string>> {
  const rows = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(or(isNotNull(schema.user.analyticsOffAt), eq(schema.user.role, "operator")));

  return new Set(rows.map((row) => row.id));
}

/**
 * `github_app_uninstalled`, sent as the uninstall webhook lands, since the workspace is deleted
 * with it and leaves nothing for the cron: how long it was installed, and on what kind of account.
 * readUninstall already left out our own and test workspaces. Never throws.
 */
export async function sendUninstallEvent(
  env: Env,
  uninstall: Uninstall,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  if (!env.POSTHOG_TOKEN) return false;

  const batch: ProductEvent[] = [
    {
      event: "github_app_uninstalled",
      distinct_id: workspaceActor(uninstall.workspaceId),
      timestamp: new Date().toISOString(),
      properties: {
        ...base(uninstall.workspaceId),
        account_type: uninstall.accountType,
        days_installed: uninstall.days,
      },
    },
  ];

  try {
    return (await postBatch(env.POSTHOG_TOKEN, batch, fetcher)) > 0;
  } catch (error) {
    log.error("operator.product_events_not_sent", "product events not sent", { events: 1, error });

    return false;
  }
}

/** Posts a batch to PostHog. Throws when PostHog refuses it. */
async function postBatch(token: string, batch: ProductEvent[], fetcher: typeof fetch) {
  const response = await fetcher(POSTHOG_BATCH_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: token, batch }),
  });

  if (!response.ok) throw new Error(`PostHog answered ${response.status}`);

  return batch.length;
}

/**
 * The cron's entry: sends the events for the 15 minutes before `at` to PostHog in one batch.
 * Does nothing without POSTHOG_TOKEN. A failed send is logged, not retried.
 */
export async function sendProductEvents(
  env: Env,
  at = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const token = env.POSTHOG_TOKEN;

  if (!token) return 0;
  const until = new Date(at.getTime());
  const since = new Date(until.getTime() - PING_WINDOW_MS);

  const batch = await collectProductEvents(
    createDb(env.DB),
    since,
    until,
    parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS),
  );

  if (batch.length === 0) return 0;

  try {
    return await postBatch(token, batch, fetcher);
  } catch (error) {
    log.error("operator.product_events_not_sent", "product events not sent", {
      events: batch.length,
      error,
    });

    return 0;
  }
}
