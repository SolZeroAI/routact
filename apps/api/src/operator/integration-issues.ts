/**
 * Workspace integrations that stopped working and need someone in the workspace to fix them: the
 * App paused (suspended) on GitHub, a provider rejecting its API token, a provider's own price file
 * that can't be read (to the provider's workspace), a telemetry export or log
 * bucket that paused after days of failed sends, or GitHub minutes that can't be read while a
 * GitHub step has a minutes limit. Unreadable minutes alone aren't one: GitHub already asks owners
 * to accept new permissions and the dashboard shows what's missing. With a limit, though, the
 * Router lets every job through (src/routing/minutes-rule.ts), so the limit is quietly off.
 * The hourly cron reads them
 * from the rows that already record each failure and keeps one health issue per problem
 * (src/operator/health-issues.ts). The health alert sweep then tells each one on its schedule (first alert,
 * two reminders over a week, then quiet): to the workspace's owners and admins
 * (src/alerts/workspace-alerts.ts), and to operators in Slack.
 */
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import {
  isUnreadReason,
  UNREAD_REASONS,
  type UnreadGitHubMinutes,
  type WorkspaceProblem,
} from "@kinhin-relay/email";
import { providerName } from "@kinhin-relay/providers";
import { type Db, isMissingTable, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { installationSettingsUrl } from "../github/github.ts";
import { workspacesLimitingGitHubMinutes } from "../routing/runner-orders.ts";
import { type HealthAlert, recordOutcomes, type WorkspaceAlert } from "./health-issues.ts";

/** A problem, its health issue key, and what operators read about it. */
export type IntegrationProblem = WorkspaceProblem & {
  key: string;
  workspaceId: string;
  summary: string;
};

const w = schema.workspace;

/** Every problem open now, by its health issue key. */
export async function findIntegrationProblems(db: Db): Promise<IntegrationProblem[]> {
  const [suspended, providers, exports, buckets, unread, priceFiles] = await Promise.all([
    db
      .select({
        workspaceId: w.id,
        id: schema.githubInstallation.id,
        accountLogin: schema.githubInstallation.accountLogin,
        accountType: schema.githubInstallation.accountType,
      })
      .from(schema.githubInstallation)
      .innerJoin(w, eq(w.installationId, schema.githubInstallation.id))
      .where(isNotNull(schema.githubInstallation.suspendedAt)),
    db
      .select({
        workspaceId: schema.providerConnection.workspaceId,
        provider: schema.providerConnection.provider,
      })
      .from(schema.providerConnection)
      .where(eq(schema.providerConnection.failure, "token_rejected")),
    db
      .select({ workspaceId: schema.telemetryExport.workspaceId })
      .from(schema.telemetryExport)
      .where(isNotNull(schema.telemetryExport.pausedAt)),
    db
      .select({ workspaceId: schema.logBucket.workspaceId })
      .from(schema.logBucket)
      .where(isNotNull(schema.logBucket.pausedAt)),
    unreadGitHubMinutes(db),
    unreadPriceFiles(db),
  ]);

  return [
    ...suspended.map(({ workspaceId, ...installation }) => ({
      key: `integration:app-suspended:${workspaceId}`,
      workspaceId,
      kind: "app-suspended" as const,
      account: installation.accountLogin,
      settingsUrl: installationSettingsUrl(installation),
      summary: "the App is paused (suspended) on GitHub",
    })),
    ...providers.map(({ workspaceId, provider }) => ({
      key: `integration:provider-token:${workspaceId}:${provider}`,
      workspaceId,
      kind: "provider-token" as const,
      providerName: providerName(provider),
      summary: `${providerName(provider)} rejected its API token`,
    })),
    ...priceFiles.map(({ workspaceId, provider, error }) => ({
      key: `integration:price-file:${workspaceId}:${provider}`,
      workspaceId,
      kind: "price-file" as const,
      providerName: providerName(provider),
      error,
      summary: `${providerName(provider)}'s price file can't be read: ${error}`,
    })),
    ...exports.map(({ workspaceId }) => ({
      key: `integration:telemetry-paused:${workspaceId}`,
      workspaceId,
      kind: "telemetry-paused" as const,
      summary: "the telemetry export paused",
    })),
    ...buckets.map(({ workspaceId }) => ({
      key: `integration:log-bucket-paused:${workspaceId}`,
      workspaceId,
      kind: "log-bucket-paused" as const,
      summary: "the log archive paused",
    })),
    ...unread.map(({ workspaceId, ...account }) => ({
      key: `integration:github-minutes:${workspaceId}`,
      workspaceId,
      kind: "github-minutes-unread" as const,
      ...account,
      summary: `the GitHub minutes limit is off: ${account.account}'s minutes can't be read (${account.reason})`,
    })),
  ];
}

/**
 * Providers whose own price file the last price check couldn't read, with the workspace that speaks
 * for them (provider_workspace). A page Kinhin Relay reads for a provider isn't theirs to fix.
 */
async function unreadPriceFiles(db: Db) {
  const check = schema.priceCheck;
  const link = schema.providerWorkspace;

  try {
    const rows = await db
      .select({ workspaceId: link.workspaceId, provider: link.provider, error: check.error })
      .from(link)
      .innerJoin(check, eq(check.provider, link.provider))
      .innerJoin(schema.provider, eq(schema.provider.id, link.provider))
      .where(and(isNotNull(check.error), isNotNull(schema.provider.priceUrl)));

    // The query keeps only rows with an error.
    return rows.map((row) => ({ ...row, error: row.error! }));
  } catch (error) {
    // Before provider_workspace's migration, no workspace speaks for a provider.
    if (isMissingTable(error)) return [];
    throw error;
  }
}

/**
 * Workspaces whose own GitHub account's minutes can't be read for a reason someone has to fix,
 * while their order, or a repository's own, limits the GitHub step's minutes.
 */
async function unreadGitHubMinutes(
  db: Db,
): Promise<(UnreadGitHubMinutes & { workspaceId: string })[]> {
  const billing = schema.actionsBilling;

  const rows = await db
    .select({
      workspaceId: w.id,
      account: schema.githubInstallation.accountLogin,
      accountType: schema.githubInstallation.accountType,
      reason: billing.failure,
    })
    .from(w)
    .innerJoin(
      billing,
      and(
        eq(billing.installationId, w.installationId),
        inArray(billing.failure, [...UNREAD_REASONS]),
      ),
    )
    .innerJoin(schema.githubInstallation, eq(schema.githubInstallation.id, w.installationId));

  const unread = rows.flatMap(({ reason, ...row }) =>
    isUnreadReason(reason) ? [{ ...row, reason }] : [],
  );

  const limited = await workspacesLimitingGitHubMinutes(
    db,
    unread.map((row) => row.workspaceId),
  );

  return unread.filter((row) => limited.has(row.workspaceId));
}

/** The hourly check: opens an issue for each new problem and clears issues whose problem is gone. */
export async function checkIntegrations(env: Env, db: Db, now = new Date()) {
  const [problems, open] = await Promise.all([
    findIntegrationProblems(db),
    db
      .select({ key: schema.healthIssue.key })
      .from(schema.healthIssue)
      .where(and(eq(schema.healthIssue.kind, "integration"), isNull(schema.healthIssue.clearedAt))),
  ]);

  const known = new Set(open.map((row) => row.key));
  const current = new Set(problems.map((problem) => problem.key));
  const started = problems.filter((problem) => !known.has(problem.key));
  // Only changes are written: a problem that stays open keeps its row as it is.
  await recordOutcomes(
    db,
    [
      ...started.map(({ key, summary }) => ({ key, kind: "integration" as const, error: summary })),
      ...[...known]
        .filter((key) => !current.has(key))
        .map((key) => ({ key, kind: "integration" as const })),
    ],
    now,
  );

  return problems.length;
}

/**
 * The integration problems due to be told (from sendHealthAlerts), re-read for what the email
 * links to, so one fixed since stays quiet.
 */
export async function integrationAlerts(db: Db, alerts: HealthAlert[]): Promise<WorkspaceAlert[]> {
  const due = new Map(
    alerts
      .filter((alert) => alert.kind === "integration" && alert.state === "failing")
      .map((alert) => [alert.key, alert.reminder]),
  );

  if (!due.size) return [];

  return (await findIntegrationProblems(db))
    .filter((problem) => due.has(problem.key))
    .map(({ key, workspaceId, summary: _summary, ...problem }) => ({
      workspaceId,
      problem,
      reminder: due.get(key) ?? false,
    }));
}
