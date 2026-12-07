/**
 * Tells operators about early-access milestones in Slack (OPERATOR_SLACK_WEBHOOK_URL).
 *
 * Most pings go out as they happen, through the operator-pings queue (src/operator/ping-queue.ts):
 * a new signup, an App install, a workspace's first machine and its first run on a machine, its
 * first run on each cloud provider other than GitHub,
 * someone's first use of the Mac app, a provider evaluation started, and an uninstall. The code
 * that writes the row queues a message naming it; handleOperatorPingBatch reads the row back,
 * renders the ping and posts it. A failed post retries with backoff. Each ping is keyed by what it's
 * about (operator_ping_sent), so a repeated message, or a second machine arriving, posts nothing.
 *
 * Two pings are about a stretch of time, so the 15-minute cron (wrangler.jsonc `triggers`) still
 * reads them from D1 for the window that just ended: runs that couldn't be routed, rolled up per
 * workspace, and a workspace that adopted the relay and then took it out (src/routing/stickiness.ts,
 * judged from default-branch runs).
 *
 * Our own workspaces (internalWorkspaceIds) and operators' own signups are left out, so our own
 * testing stays quiet. So are test accounts that aren't operators, by GitHub user id
 * (OPERATOR_PINGS_IGNORE_GITHUB_IDS): their signups, their personal account's install, and
 * workspaces where everyone is a test account or an operator.
 */
import { HOSTED_PROVIDER_IDS, providerName } from "@kinhin-relay/providers";
import { and, asc, desc, eq, gte, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { type Db, createDb, isMissingTable, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { internalWorkspaceIds } from "./internal-workspaces.ts";
import { type OperatorPingMessage, enqueueOperatorPing } from "./ping-queue.ts";
import { retryDelaySeconds } from "../queue-retry.ts";
import { SETTLE_MS, workspaceStickiness } from "../routing/stickiness.ts";
import { log } from "../log.ts";
import { DAY_MS } from "../time.ts";

export const PING_WINDOW_MS = 15 * 60 * 1000;

const MACHINE_ARRIVALS = ["machine.enrolled", "machine.connected"];

// A workspace's first machine, first machine run or install is pinged only while this fresh, so a
// machine reconnecting or a sign-in re-saving an old workspace doesn't announce it again.
export const FIRST_FRESH_MS = 2 * 60 * 60 * 1000;

/** Escapes text for Slack's mrkdwn, so a name can't add formatting or links. */
export function esc(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A Slack mrkdwn link on GitHub, for a path such as `owner/repo/actions/runs/1`. */
export function githubLink(path: string, text: string) {
  return `<https://github.com/${encodeURI(path).replace(/[|>]/g, encodeURIComponent)}|${esc(text)}>`;
}

/** Posts `text` to a Slack (`text`) or Discord (`content`) incoming webhook. Throws on a non-2xx. */
export async function postToWebhook(url: string, text: string, fetcher: typeof fetch = fetch) {
  const response = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, content: text }),
  });

  if (!response.ok) throw new Error(`webhook answered ${response.status}`);
}

/** GitHub user ids from a comma-separated list, ignoring anything that isn't one. */
export function parseGithubIds(value: string | undefined): number[] {
  return (value ?? "")
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((id) => Number.isInteger(id) && id > 0);
}

/**
 * The test accounts' users, and the workspaces that are only theirs: everyone in it is a test
 * account or an operator, it's a test account's personal install, or, before members sync, a test
 * account installed it.
 */
export async function testAccounts(db: Db, githubIds: number[]) {
  if (githubIds.length === 0) return { users: new Set<string>(), workspaces: new Set<string>() };
  const ids = githubIds.map(String);

  const accounts = await db
    .select({ userId: schema.account.userId })
    .from(schema.account)
    .where(and(eq(schema.account.providerId, "github"), inArray(schema.account.accountId, ids)));

  const users = new Set(accounts.map((row) => row.userId));

  const [members, installs] = await Promise.all([
    db
      .select({
        workspaceId: schema.workspaceMember.workspaceId,
        userId: schema.workspaceMember.userId,
        role: schema.user.role,
      })
      .from(schema.workspaceMember)
      .innerJoin(schema.user, eq(schema.user.id, schema.workspaceMember.userId)),
    db
      .select({
        id: schema.workspace.id,
        accountId: schema.githubInstallation.accountId,
        installerGithubId: schema.githubInstallation.installerGithubId,
        members: sql<number>`(select count(*) from ${schema.workspaceMember} where ${schema.workspaceMember.workspaceId} = ${schema.workspace.id})`,
      })
      .from(schema.workspace)
      .innerJoin(
        schema.githubInstallation,
        eq(schema.githubInstallation.id, schema.workspace.installationId),
      ),
  ]);

  const workspaces = new Set<string>();

  for (const [workspaceId, rows] of Map.groupBy(members, (row) => row.workspaceId)) {
    if (
      rows.some((row) => users.has(row.userId)) &&
      rows.every((row) => users.has(row.userId) || row.role === "operator")
    )
      workspaces.add(workspaceId);
  }

  for (const install of installs) {
    if (
      githubIds.includes(install.accountId) ||
      (Number(install.members) === 0 &&
        install.installerGithubId !== null &&
        githubIds.includes(install.installerGithubId))
    )
      workspaces.add(install.id);
  }

  return { users, workspaces };
}

export interface Exclusions {
  // Our own workspaces and the test accounts' workspaces.
  ours: Set<string>;
  // The test accounts' users.
  testUsers: Set<string>;
}

/** What the pings leave out: our own workspaces, and test accounts by GitHub id. */
export async function loadExclusions(db: Db, ignoredGithubIds: number[]): Promise<Exclusions> {
  const tests = await testAccounts(db, ignoredGithubIds);

  return {
    ours: new Set([...(await internalWorkspaceIds(db)), ...tests.workspaces]),
    testUsers: tests.users,
  };
}

/** The operator_ping_sent key for a queued ping, or null for one that isn't deduplicated. */
export function pingKey(message: OperatorPingMessage): string | null {
  switch (message.kind) {
    case "signup":
    case "mac_app":
      return `${message.kind}:${message.userId}`;
    case "install":
    case "first_machine":
    case "first_machine_run":
      return `${message.kind}:${message.workspaceId}`;
    case "first_cloud_run":
      return `first_cloud_run:${message.workspaceId}:${message.provider}`;
    case "evaluation":
      return `evaluation:${message.evaluationId}`;
    case "text":
      return null;
  }
}

/**
 * The Slack text for a queued ping, or null when there's nothing to say: the row is gone, it's
 * ours or a test account's, or it isn't a first. `exclusions` is loaded only when needed.
 */
export async function renderOperatorPing(
  db: Db,
  message: OperatorPingMessage,
  now: number,
  exclusions: () => Promise<Exclusions>,
): Promise<string | null> {
  const fresh = (at: Date) => at.getTime() >= now - FIRST_FRESH_MS;

  switch (message.kind) {
    case "text":
      return message.text;

    case "signup": {
      const [user] = await db
        .select({
          id: schema.user.id,
          name: schema.user.name,
          email: schema.user.email,
          role: schema.user.role,
        })
        .from(schema.user)
        .where(eq(schema.user.id, message.userId))
        .limit(1);

      if (!user || user.role === "operator" || (await exclusions()).testUsers.has(user.id))
        return null;

      return `:wave: New signup: *${esc(user.name)}* (${esc(user.email)})`;
    }

    case "install": {
      const [install] = await db
        .select({
          id: schema.workspace.id,
          createdAt: schema.workspace.createdAt,
          login: schema.githubInstallation.accountLogin,
          type: schema.githubInstallation.accountType,
          selection: schema.githubInstallation.repositorySelection,
        })
        .from(schema.workspace)
        .innerJoin(
          schema.githubInstallation,
          eq(schema.githubInstallation.id, schema.workspace.installationId),
        )
        .where(eq(schema.workspace.id, message.workspaceId))
        .limit(1);

      if (!install || !fresh(install.createdAt) || (await exclusions()).ours.has(install.id))
        return null;
      const kind = install.type === "Organization" ? "org" : "personal account";
      const repos = install.selection === "all" ? "all repos" : "selected repos";

      return `:electric_plug: App installed on the ${kind} *${githubLink(install.login, install.login)}* (${repos})`;
    }

    // The workspace's first machine: its earliest arrival, while that's fresh.
    case "first_machine": {
      const events = schema.activityEvent;

      const [arrival] = await db
        .select({
          workspace: schema.workspace.name,
          data: events.data,
          occurredAt: events.occurredAt,
          deviceModel: schema.machine.deviceModel,
          os: schema.machine.os,
          source: schema.machine.source,
        })
        .from(events)
        .innerJoin(schema.workspace, eq(schema.workspace.id, events.workspaceId))
        .leftJoin(schema.machine, eq(schema.machine.id, events.machineId))
        .where(
          and(eq(events.workspaceId, message.workspaceId), inArray(events.type, MACHINE_ARRIVALS)),
        )
        .orderBy(asc(events.occurredAt), asc(events.id))
        .limit(1);

      if (
        !arrival ||
        !fresh(arrival.occurredAt) ||
        (await exclusions()).ours.has(message.workspaceId)
      )
        return null;

      const name =
        typeof arrival.data.machineName === "string" ? arrival.data.machineName : "a machine";

      const about = [arrival.deviceModel, arrival.os].filter(Boolean).join(", ");

      const what =
        arrival.source === "github" ? "first self-hosted runner added" : "first machine connected";

      return `:computer: *${esc(arrival.workspace)}*: ${what}, ${esc(name)}${about ? ` (${esc(about)})` : ""}`;
    }

    // The workspace's first run routed to a machine, while that's fresh.
    case "first_machine_run": {
      const decisions = schema.routeDecision;

      const [run] = await db
        .select({
          workspace: schema.workspace.name,
          repository: schema.githubRepository.fullName,
          runId: decisions.runId,
          startedBy: decisions.startedByLogin,
          createdAt: decisions.createdAt,
        })
        .from(decisions)
        .innerJoin(schema.workspace, eq(schema.workspace.id, decisions.workspaceId))
        .leftJoin(schema.githubRepository, eq(schema.githubRepository.id, decisions.repositoryId))
        .where(and(eq(decisions.step, "machine"), eq(decisions.workspaceId, message.workspaceId)))
        .orderBy(asc(decisions.createdAt), asc(decisions.id))
        .limit(1);

      if (!run || !fresh(run.createdAt) || (await exclusions()).ours.has(message.workspaceId))
        return null;

      const where = run.repository
        ? ` in ${githubLink(`${run.repository}/actions/runs/${run.runId}`, run.repository)}`
        : "";

      const who = run.startedBy ? `, started by ${esc(run.startedBy)}` : "";

      return `:tada: *${esc(run.workspace)}*: first run routed to a machine${where}${who}`;
    }

    // The workspace's first run routed to this cloud provider, while that's fresh. An evaluation's
    // runs don't count: starting one has its own ping.
    case "first_cloud_run": {
      const decisions = schema.routeDecision;
      const notEvaluation = isNull(schema.evaluation.id);

      const fromEvaluation = and(
        eq(schema.evaluation.repositoryId, decisions.repositoryId),
        eq(schema.evaluation.runId, decisions.runId),
      );

      const [run] = await db
        .select({
          workspace: schema.workspace.name,
          repository: schema.githubRepository.fullName,
          runId: decisions.runId,
          startedBy: decisions.startedByLogin,
          createdAt: decisions.createdAt,
        })
        .from(decisions)
        .innerJoin(schema.workspace, eq(schema.workspace.id, decisions.workspaceId))
        .leftJoin(schema.githubRepository, eq(schema.githubRepository.id, decisions.repositoryId))
        .leftJoin(schema.evaluation, fromEvaluation)
        .where(
          and(
            eq(decisions.step, message.provider),
            eq(decisions.workspaceId, message.workspaceId),
            notEvaluation,
          ),
        )
        .orderBy(asc(decisions.createdAt), asc(decisions.id))
        .limit(1);

      if (!run || !fresh(run.createdAt) || (await exclusions()).ours.has(message.workspaceId))
        return null;

      // Whether an earlier run went to another cloud provider, or this is their first.
      const [earlier] = await db
        .select({ id: decisions.id })
        .from(decisions)
        .leftJoin(schema.evaluation, fromEvaluation)
        .where(
          and(
            eq(decisions.workspaceId, message.workspaceId),
            inArray(decisions.step, [...HOSTED_PROVIDER_IDS]),
            ne(decisions.step, message.provider),
            lt(decisions.createdAt, run.createdAt),
            notEvaluation,
          ),
        )
        .limit(1);

      const where = run.repository
        ? ` in ${githubLink(`${run.repository}/actions/runs/${run.runId}`, run.repository)}`
        : "";

      const first = earlier ? "" : " (first cloud runner)";
      const who = run.startedBy ? `, started by ${esc(run.startedBy)}` : "";

      return `:cloud: *${esc(run.workspace)}*: first run routed to *${esc(providerName(message.provider))}*${first}${where}${who}`;
    }

    // Someone's first Mac app hello (mac_app_first_use, written by MachineLink). Quiet for
    // operators and test accounts, and when the machine only takes jobs in our own workspaces.
    case "mac_app": {
      const [first] = await db
        .select({
          userId: schema.macAppFirstUse.userId,
          machineId: schema.macAppFirstUse.machineId,
          version: schema.macAppFirstUse.macAppVersion,
          person: schema.user.name,
          role: schema.user.role,
          machine: schema.machine.name,
          deviceModel: schema.machine.deviceModel,
        })
        .from(schema.macAppFirstUse)
        .innerJoin(schema.user, eq(schema.user.id, schema.macAppFirstUse.userId))
        .leftJoin(schema.machine, eq(schema.machine.id, schema.macAppFirstUse.machineId))
        .where(eq(schema.macAppFirstUse.userId, message.userId))
        .limit(1)
        .catch((error: unknown) => {
          if (isMissingTable(error)) return [];
          throw error;
        });

      if (!first || first.role === "operator") return null;
      const { ours, testUsers } = await exclusions();

      if (testUsers.has(first.userId)) return null;

      const workspaces = first.machineId
        ? await db
            .select({ id: schema.workspace.id, name: schema.workspace.name })
            .from(schema.machineWorkspace)
            .innerJoin(
              schema.workspace,
              eq(schema.workspace.id, schema.machineWorkspace.workspaceId),
            )
            .where(eq(schema.machineWorkspace.machineId, first.machineId))
        : [];

      const theirs = workspaces.filter((workspace) => !ours.has(workspace.id));

      if (workspaces.length > 0 && theirs.length === 0) return null;

      const on = first.machine
        ? ` on ${esc(first.machine)}${first.deviceModel ? ` (${esc(first.deviceModel)})` : ""}`
        : "";

      const where = theirs.length
        ? ` for ${theirs.map((workspace) => `*${esc(workspace.name)}*`).join(", ")}`
        : "";

      return `:apple: *${esc(first.person)}* started using the Mac app ${esc(first.version)}${on}${where}`;
    }

    // A provider evaluation started (src/reports/evaluations.ts). Quiet for our own workspaces,
    // and when an operator or a test account started it.
    case "evaluation": {
      const [evaluation] = await db
        .select({
          workspaceId: schema.evaluation.workspaceId,
          workspace: schema.workspace.name,
          provider: schema.evaluation.provider,
          vcpus: schema.evaluation.vcpus,
          runs: schema.evaluation.runs,
          repository: schema.evaluation.repositoryFullName,
          workflowPath: schema.evaluation.workflowPath,
          workflowName: schema.evaluation.workflowName,
          startedById: schema.evaluation.startedById,
          person: schema.user.name,
          role: schema.user.role,
        })
        .from(schema.evaluation)
        .innerJoin(schema.workspace, eq(schema.workspace.id, schema.evaluation.workspaceId))
        .leftJoin(schema.user, eq(schema.user.id, schema.evaluation.startedById))
        .where(eq(schema.evaluation.id, message.evaluationId))
        .limit(1);

      if (!evaluation || evaluation.role === "operator") return null;
      const { ours, testUsers } = await exclusions();

      if (ours.has(evaluation.workspaceId)) return null;

      if (evaluation.startedById && testUsers.has(evaluation.startedById)) return null;

      const workflow = githubLink(
        `${evaluation.repository}/blob/HEAD/${evaluation.workflowPath}`,
        `${evaluation.repository} › ${evaluation.workflowName ?? evaluation.workflowPath}`,
      );

      const who = evaluation.person ? `, started by ${esc(evaluation.person)}` : "";

      return `:test_tube: *${esc(evaluation.workspace)}* started evaluating *${esc(providerName(evaluation.provider))}* (${evaluation.vcpus} vCPU, ${evaluation.runs} runs) on ${workflow}${who}`;
    }
  }
}

/**
 * The operator-pings queue's consumer: renders each message and posts it to Slack. A ping with a
 * key is claimed in operator_ping_sent before it's posted, so a repeat posts nothing; a failed post
 * gives the claim back and retries with backoff, until the queue's max_retries drops it. Without
 * OPERATOR_SLACK_WEBHOOK_URL, messages are dropped.
 */
export async function handleOperatorPingBatch(
  batch: MessageBatch<OperatorPingMessage>,
  env: Env,
  now = Date.now(),
  fetcher: typeof fetch = fetch,
) {
  const url = env.OPERATOR_SLACK_WEBHOOK_URL;

  if (!url) return batch.ackAll();
  const db = createDb(env.DB);
  let loaded: Promise<Exclusions> | undefined;

  const exclusions = () =>
    (loaded ??= loadExclusions(db, parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS)));

  const sent = schema.operatorPingSent;

  for (const message of batch.messages) {
    const key = pingKey(message.body);
    let claimed = false;

    try {
      if (key) {
        const [done] = await db
          .select({ key: sent.key })
          .from(sent)
          .where(eq(sent.key, key))
          .limit(1);

        if (done) {
          message.ack();
          continue;
        }
      }

      const text = await renderOperatorPing(db, message.body, now, exclusions);

      if (text === null) {
        message.ack();
        continue;
      }

      if (key) {
        const [claim] = await db
          .insert(sent)
          .values({ key, sentAt: new Date(now) })
          .onConflictDoNothing()
          .returning({ key: sent.key });

        if (!claim) {
          message.ack();
          continue;
        }

        claimed = true;
      }

      await postToWebhook(url, text, fetcher);
      message.ack();
    } catch (error) {
      if (claimed && key)
        await db
          .delete(sent)
          .where(eq(sent.key, key))
          .catch(() => {});
      log.error("operator.ping_not_sent", "operator ping not sent", {
        kind: message.body.kind,
        attempts: message.attempts,
        error,
      });
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

/**
 * The cron's pings for what happened in [since, until), oldest first: runs that couldn't be routed
 * and workspaces that took the relay out. `ignoredGithubIds` are test accounts to leave out, like
 * our own.
 */
export async function collectOperatorPings(
  db: Db,
  since: Date,
  until: Date,
  ignoredGithubIds: number[] = [],
): Promise<string[]> {
  const { ours } = await loadExclusions(db, ignoredGithubIds);
  const pings: { at: number; text: string }[] = [];
  const events = schema.activityEvent;
  const inWindow = and(gte(events.occurredAt, since), lt(events.occurredAt, until));

  // Runs that couldn't be routed, one ping per workspace for the window.
  const unroutable = await db
    .select({
      workspaceId: events.workspaceId,
      workspace: schema.workspace.name,
      data: events.data,
      occurredAt: events.occurredAt,
    })
    .from(events)
    .innerJoin(schema.workspace, eq(schema.workspace.id, events.workspaceId))
    .where(and(eq(events.type, "job.unroutable"), inWindow))
    .orderBy(desc(events.id));

  const byWorkspace = Map.groupBy(
    unroutable.filter((row) => !ours.has(row.workspaceId)),
    (row) => row.workspaceId,
  );

  for (const rows of byWorkspace.values()) {
    const latest = rows[0]!;
    const repository = typeof latest.data.repository === "string" ? latest.data.repository : null;
    const reason = typeof latest.data.reason === "string" ? latest.data.reason : null;
    const runId = typeof latest.data.runId === "number" ? latest.data.runId : null;
    const runs = rows.length === 1 ? "1 run" : `${rows.length} runs`;

    const where =
      repository &&
      (runId ? githubLink(`${repository}/actions/runs/${runId}`, repository) : esc(repository));

    const detail = [where && `in ${where}`, reason && `"${esc(reason)}"`]
      .filter(Boolean)
      .join(": ");

    pings.push({
      at: latest.occurredAt.getTime(),
      text: `:warning: *${esc(latest.workspace)}*: ${runs} couldn't be routed in the last 15 minutes${detail ? `. Latest ${detail}` : ""}`,
    });
  }

  // A workspace that adopted the relay and took it out, pinged in the window its state flipped.
  // That is SETTLE_MS after the run that tipped it finished, so only worth reading every run when
  // one changed lately (through workflow_run_updated_idx).
  const [arrived] = await db
    .select({ id: schema.workflowRun.id })
    .from(schema.workflowRun)
    .where(gte(schema.workflowRun.githubUpdatedAt, new Date(since.getTime() - 2 * SETTLE_MS)))
    .limit(1);

  const stickiness = arrived
    ? await workspaceStickiness(db, until.getTime())
    : new Map<string, never>();

  const removed = [...stickiness].filter(([workspaceId, state]) => {
    if (ours.has(workspaceId) || state.state !== "removed") return false;
    const flipped = Date.parse(state.since);

    return flipped >= since.getTime() && flipped < until.getTime();
  });

  if (removed.length) {
    const rows = await db
      .select({
        id: schema.workspace.id,
        name: schema.workspace.name,
      })
      .from(schema.workspace)
      .where(
        inArray(
          schema.workspace.id,
          removed.map(([id]) => id),
        ),
      );

    const byId = new Map(rows.map((row) => [row.id, row]));

    for (const [workspaceId, state] of removed) {
      const workspace = byId.get(workspaceId);
      const lastRelay = new Date(state.lastRelayAt).toUTCString();
      pings.push({
        at: Date.parse(state.since),
        text: `:leftwards_arrow_with_hook: *${esc(workspace?.name ?? workspaceId)}* took the relay out: ${state.runsWithout} runs without it in ${githubLink(state.repository, state.repository)} since its last relay (${state.workflowPath ? githubLink(`${state.repository}/blob/HEAD/${state.workflowPath}`, state.workflow) : esc(state.workflow)}, ${lastRelay})`,
      });
    }
  }

  return pings.sort((a, b) => a.at - b.at).map((ping) => ping.text);
}

/** An installation about to be forgotten (the `installation.deleted` webhook), read once for every consumer. */
export type Uninstall = {
  workspaceId: string;
  login: string;
  accountType: "organization" | "personal";
  /** Whole days it was installed. */
  days: number;
};

/**
 * The installation an `installation.deleted` webhook is about to forget, or null when it stays
 * quiet: our own and test workspaces, and a workspace that's already gone (an operator delete).
 * The Slack ping (pingUninstall) and the PostHog event (product-events.ts) both use it.
 */
export async function readUninstall(
  env: Env,
  db: Db,
  installationId: number,
  now = Date.now(),
): Promise<Uninstall | null> {
  const [install] = await db
    .select({
      id: schema.workspace.id,
      createdAt: schema.workspace.createdAt,
      login: schema.githubInstallation.accountLogin,
      type: schema.githubInstallation.accountType,
    })
    .from(schema.workspace)
    .innerJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .where(eq(schema.workspace.installationId, installationId))
    .limit(1);

  if (!install) return null;
  const { ours } = await loadExclusions(db, parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS));

  if (ours.has(install.id)) return null;

  return {
    workspaceId: install.id,
    login: install.login,
    accountType: install.type === "Organization" ? "organization" : "personal",
    days: Math.floor((now - install.createdAt.getTime()) / DAY_MS),
  };
}

/** The "App uninstalled" text for an installation about to be forgotten, or null (readUninstall). */
export async function uninstallPingText(
  env: Env,
  db: Db,
  installationId: number,
  now = Date.now(),
): Promise<string | null> {
  const uninstall = await readUninstall(env, db, installationId, now);

  return uninstall && uninstallText(uninstall);
}

function uninstallText({ login, accountType, days }: Uninstall) {
  const kind = accountType === "organization" ? "org" : "personal account";

  const when =
    days === 0 ? "on the day it was installed" : `after ${days === 1 ? "1 day" : `${days} days`}`;

  return `:wastebasket: App uninstalled from the ${kind} *${githubLink(login, login)}* ${when}`;
}

/**
 * Queues "App uninstalled" before the installation is forgotten, rendered now since nothing of it
 * is left for the consumer to read afterwards. A failure is logged, never thrown, so the uninstall
 * still goes through.
 */
export async function pingUninstall(env: Env, uninstall: Uninstall) {
  if (!env.OPERATOR_SLACK_WEBHOOK_URL) return false;

  try {
    await enqueueOperatorPing({ kind: "text", text: uninstallText(uninstall) });

    return true;
  } catch (error) {
    log.error("operator.uninstall_ping_failed", "uninstall ping not sent", { error });

    return false;
  }
}

/**
 * The cron's entry: posts the pings for the 15 minutes before `at`. Does nothing without
 * OPERATOR_SLACK_WEBHOOK_URL. A failed post is logged and the rest still go out.
 */
export async function sendOperatorPings(
  env: Env,
  at = new Date(),
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const url = env.OPERATOR_SLACK_WEBHOOK_URL;

  if (!url) return 0;
  const until = new Date(at.getTime());
  const since = new Date(until.getTime() - PING_WINDOW_MS);

  const pings = await collectOperatorPings(
    createDb(env.DB),
    since,
    until,
    parseGithubIds(env.OPERATOR_PINGS_IGNORE_GITHUB_IDS),
  );

  let sent = 0;

  for (const text of pings) {
    try {
      await postToWebhook(url, text, fetcher);
      sent += 1;
    } catch (error) {
      log.error("operator.ping_not_sent", "operator ping not sent", { error });
    }
  }

  return sent;
}
