// GitHub Actions minutes per GitHub account, read from each account's billing usage report (#116), so
// the minutes rule (#117) can stop sending jobs to GitHub-hosted runners before the account's
// included quota runs out. Everything is per installation (one GitHub account), never pooled
// across a workspace: each account has its own quota.
//
// Orgs are read with the Kinhin Relay Spend App's installation token when the org has installed it
// (src/github/spend-app.ts), falling back to the main App's (Organization Administration: read) if GitHub
// refuses it. An org that installed the main App before it asked for Organization Administration,
// and hasn't accepted it since, gets refused by both until it accepts or installs Spend.
// A personal account's report only opens to its owner's own user-to-server token (User permission
// Plan: read), so those are read with the token from the owner's Kinhin Relay sign-in (#208).
//
// An org inside a GitHub enterprise shares the enterprise's pooled minutes, which only an install
// on the enterprise can read (src/github/enterprise.ts). The poll reads each enterprise install's report
// too, and an enterprise org is judged against its enterprise's minutes.
//
// The cron polls every 15 minutes. GitHub's billing lags about 6-90 minutes and arrives in bursts
// (#115), which #117's burn-rate margin covers.
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { UNREAD_REASONS } from "@kinhin-relay/email";
import { recordOverage } from "../../reports/activity.ts";
import { createAuth } from "../../auth/auth.ts";
import { changedRows, jsonStatements } from "../../db/changed-rows.ts";
import { createDb, type Db, isMissingTable, prepare, schema } from "../../db/index.ts";
import type { Env } from "../../env.ts";
import { enqueueInstallationTasks } from "../../github/installation-queue.ts";
import { linkEnterpriseOrganizations } from "../../github/enterprise.ts";
import { userGitHubToken } from "../../github/installations.ts";
import { spendAppToken, spendInstallationId } from "../../github/spend-app.ts";
import {
  enterpriseBillingUsage,
  enterpriseBudgets,
  orgBillingUsage,
  orgBudgets,
  orgPlan,
  userBillingUsage,
  userPlan,
  type BillingBudget,
  type BillingUsageItem,
} from "../../github/billing-api.ts";
import { GitHubAccessError, GitHubError } from "../../github/github-api.ts";
import { appInstallationToken } from "../../github/github-app.ts";
import { log } from "../../log.ts";
import { isTransient } from "../../transient.ts";
import { type DayUsage, type MinutesProjection, projectMinutes } from "./minutes-projection.ts";

/**
 * Included Actions minutes per plan. GitHub counts them in Linux 2-core minutes; other runners use
 * the quota faster, in proportion to their price. Personal accounts use the same names (free, pro).
 */
export const PLAN_QUOTA_MINUTES: Record<string, number> = {
  free: 2000,
  pro: 3000,
  team: 3000,
};

// Enterprise orgs share their enterprise's pooled quota, which an org-level read can't see. Shown
// as "not available" until the App is installed on the enterprise too.
const ENTERPRISE_PLANS = new Set(["enterprise", "business_plus"]);

// Included Actions minutes for a GitHub Enterprise Cloud enterprise, shared by all its orgs.
export const ENTERPRISE_QUOTA_MINUTES = 50_000;

// USD per Linux 2-core minute (Nov 2026). Converts what a cycle's usage is worth into quota minutes,
// so a macOS minute counts as the ~10 Linux minutes of quota it uses.
const LINUX_MINUTE_USD = 0.006;

const HOUR_MS = 3_600_000;

// Burn rate looks at this much recent history.
export const BURN_WINDOW_MS = 2 * HOUR_MS;

// Shorter than this between the first and last reading in the window gives no burn rate.
const MIN_BURN_SPAN_MS = 10 * 60_000;
export const READING_RETENTION_MS = 48 * HOUR_MS;

// An account whose billing GitHub refused is read again after this long, or sooner once something
// that could fix it happens: the installation changes (permissions accepted), the owner of a
// personal account signs in again, or the org installs the Spend App.
export const REFUSED_RETRY_MS = 6 * HOUR_MS;

// An account with a job finished in the last ACTIVE_POLL_MS is read on every 15-minute poll; any
// other about hourly (the poll after IDLE_POLL_MS passed).
const ACTIVE_POLL_MS = 2 * HOUR_MS;
const IDLE_POLL_MS = 55 * 60_000;

// Failures that mean the read can't work until someone acts, as opposed to an error. A personal
// account's owner whose token stopped refreshing is one: asking again only gets GitHub to refuse
// the same refresh token. The same list decides who's told a minutes limit isn't applied.
const REFUSALS = [...UNREAD_REASONS];

export type AccountUsageReason =
  // An enterprise org, and the App isn't installed on its enterprise.
  | "enterprise"
  // The App is on the enterprise, but GitHub refused its billing: the enterprise owner hasn't
  // accepted the App's enterprise billing permission.
  | "enterprise_permission"
  | "missing_permission"
  // A personal account whose owner has no usable sign-in token in this workspace: they aren't a
  // member, never signed in, or their token stopped refreshing. Signing in again fixes it.
  | "sign_in_needed"
  | "unknown_plan"
  | "not_read_yet"
  | "error";

/** One GitHub account's Actions usage this cycle, as GET /api/usage/actions and #117 read it. */
export interface AccountUsage {
  installationId: number;
  accountLogin: string;
  accountType: string;
  status: "ok" | "not_available";
  // Why it's not available; null when status is "ok".
  reason: AccountUsageReason | null;
  plan: string | null;
  // From PLAN_QUOTA_MINUTES only. #117 applies its typed override on top.
  quotaMinutes: number | null;
  // Private-repo (and unknown-repo) Actions minutes this cycle, in Linux 2-core minutes.
  usedMinutes: number;
  // USD, private and unknown repos, this cycle, before discounts.
  grossAmount: number;
  // USD GitHub billed this cycle, all repos. Above 0 means the account went past its quota.
  netAmount: number;
  // Minutes per hour over the last two hours of readings; null with too few readings.
  burnRatePerHour: number | null;
  budget: { amountUsd: number; preventFurtherUsage: boolean } | null;
  cycleStart: string;
  readAt: string | null;
  // Whether the org installed the Kinhin Relay Spend App, which reads its billing. Null for a
  // personal account, whose billing is read with its owner's sign-in instead.
  spendApp: boolean | null;
  // The enterprise whose shared minutes these are (its slug), when the org is in one we read.
  // Every number above is then the enterprise's.
  enterprise: string | null;
  // With `enterprise`: this org's own share of the enterprise's used minutes. Only on the
  // dashboard's reads (withProjection).
  orgUsedMinutes?: number;
  // Where the cycle is headed at the recent pace. Only on the dashboard's reads (withProjection),
  // not routing's; null without a quota or on the cycle's first day.
  projection?: MinutesProjection | null;
}

/** The start of the billing cycle `now` is in: the UTC calendar month. */
export function cycleStart(now: Date) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/** One account the 15-minute poll reads, as its queue message carries it. */
export interface UsageAccount {
  id: number;
  accountId: number;
  accountLogin: string;
  accountType: string;
  workspaceId: string | null;
}

/**
 * The 15-minute poll: queues one read per connected, unsuspended installation
 * (src/github/installation-tasks.ts), so each account is read in its own consumer invocation however many
 * there are, and drops readings past retention. Accounts that finished no job lately wait about an
 * hour between reads; accounts whose billing GitHub refused wait for REFUSED_RETRY_MS or a change
 * that could fix it.
 */
export async function pollActionsUsage(env: Env, now = new Date()) {
  const db = createDb(env.DB);
  const checkedAt = schema.actionsBilling.checkedAt;

  // Something changed that could fix a failed read: read it now.
  const fixable = or(
    gt(schema.githubInstallation.githubStateAt, checkedAt),
    gt(schema.spendInstallation.createdAt, checkedAt),
    gt(schema.account.updatedAt, checkedAt),
  );

  // A read GitHub refused waits REFUSED_RETRY_MS.
  const retryDue = or(
    isNull(schema.actionsBilling.failure),
    notInArray(schema.actionsBilling.failure, REFUSALS),
    lt(checkedAt, new Date(now.getTime() - REFUSED_RETRY_MS)),
  );

  // An account that finished no job lately is read about hourly: its usage barely moves, and each
  // read is a queue message and a few D1 writes. Enterprises are read every time.
  const due = or(
    eq(schema.githubInstallation.accountType, "Enterprise"),
    isNull(checkedAt),
    lt(checkedAt, new Date(now.getTime() - IDLE_POLL_MS)),
    exists(
      db
        .select({ one: sql`1` })
        .from(schema.jobTiming)
        .where(
          and(
            eq(schema.jobTiming.installationId, schema.githubInstallation.id),
            gte(schema.jobTiming.completedAt, new Date(now.getTime() - ACTIVE_POLL_MS)),
          ),
        ),
    ),
  );

  const accounts: UsageAccount[] = await db
    .select({
      id: schema.githubInstallation.id,
      accountId: schema.githubInstallation.accountId,
      accountLogin: schema.githubInstallation.accountLogin,
      accountType: schema.githubInstallation.accountType,
      workspaceId: schema.workspace.id,
    })
    .from(schema.githubInstallation)
    .leftJoin(schema.workspace, eq(schema.workspace.installationId, schema.githubInstallation.id))
    .leftJoin(
      schema.actionsBilling,
      eq(schema.actionsBilling.installationId, schema.githubInstallation.id),
    )
    .leftJoin(
      schema.spendInstallation,
      eq(schema.spendInstallation.accountId, schema.githubInstallation.accountId),
    )
    // A personal account's owner: signing in again updates their GitHub sign-in.
    .leftJoin(
      schema.account,
      and(
        eq(schema.githubInstallation.accountType, "User"),
        eq(schema.account.providerId, "github"),
        eq(schema.account.accountId, sql`cast(${schema.githubInstallation.accountId} as text)`),
      ),
    )
    .where(
      and(
        // Workspace installs, and enterprise installs (which have none).
        or(isNotNull(schema.workspace.id), eq(schema.githubInstallation.accountType, "Enterprise")),
        isNull(schema.githubInstallation.suspendedAt),
        or(fixable, and(retryDue, due)),
      ),
    );

  await enqueueInstallationTasks(
    env,
    accounts.map((account) => ({
      kind: "actions-usage",
      account,
      at: now.toISOString(),
    })),
  );
  await db
    .delete(schema.actionsUsageReading)
    .where(lt(schema.actionsUsageReading.readAt, new Date(now.getTime() - READING_RETENTION_MS)));
}

/**
 * Read one account's usage (an org with the App's token, a personal account with its owner's). A
 * failure is recorded for the dashboard rather than thrown: the next poll tries again.
 */
export async function pollAccount(env: Env, account: UsageAccount, now: Date) {
  const db = createDb(env.DB);

  try {
    if (isPersonal(account)) {
      const token = await ownerToken(createAuth(env), db, account);

      if (!token) {
        await recordFailure(
          db,
          account.id,
          "sign_in_needed",
          "No sign-in token for the account's owner in this workspace",
          now,
        );

        return;
      }

      await pollInstallation(db, token, account, now);

      return;
    }

    const mainToken = () => appInstallationToken(env, account.id);

    if (account.accountType === "Enterprise") {
      await pollInstallation(db, await mainToken(), account, now);

      return;
    }

    const spend = await spendInstallationId(db, account.accountId);

    if (spend) await pollInstallation(db, await spendAppToken(env, spend), account, now, mainToken);
    else await pollInstallation(db, await mainToken(), account, now);
  } catch (error) {
    // Couldn't get a token (GitHub down, App removed before the webhook landed). Recorded so the
    // dashboard says why, and the next poll tries again.
    await recordFailure(db, account.id, "error", error, now);
    logFailure(account.id, error);
  }
}

const isPersonal = (installation: { accountType: string }) => installation.accountType === "User";

const accountKind = (accountType: string) =>
  accountType === "Enterprise" ? "enterprise" : accountType === "User" ? "user" : "org";

/**
 * The personal account owner's GitHub token, from their Kinhin Relay sign-in. Only the owner's
 * token can read the account's billing, and only while they're a member of the workspace the
 * installation belongs to: someone who left keeps their token out of it. Null when there's none.
 */
async function ownerToken(
  auth: ReturnType<typeof createAuth>,
  db: Db,
  installation: { accountId: number; workspaceId: string | null },
) {
  if (!installation.workspaceId) return null;

  const [owner] = await db
    .select({ userId: schema.account.userId })
    .from(schema.account)
    .innerJoin(
      schema.workspaceMember,
      and(
        eq(schema.workspaceMember.userId, schema.account.userId),
        eq(schema.workspaceMember.workspaceId, installation.workspaceId),
      ),
    )
    .where(
      and(
        eq(schema.account.providerId, "github"),
        eq(schema.account.accountId, String(installation.accountId)),
      ),
    )
    .limit(1);

  return owner ? userGitHubToken(auth, db, owner.userId) : null;
}

/**
 * Read one account's plan, budget and this month's usage, and store them. An org takes an
 * installation token; a personal account takes its owner's user token and has no budget to read
 * (GitHub has no budgets endpoint for users). If GitHub refuses the usage read and there's a
 * `fallback` token, the read is tried again with it.
 */
export async function pollInstallation(
  db: Db,
  token: string,
  installation: {
    id: number;
    accountLogin: string;
    accountType?: string;
    workspaceId?: string | null;
  },
  now = new Date(),
  fallback?: () => Promise<string>,
): Promise<void> {
  const org = installation.accountLogin;
  const kind = accountKind(installation.accountType ?? "Organization");
  const enterprise = kind === "enterprise";
  const start = cycleStart(now);

  const month = {
    year: start.getUTCFullYear(),
    month: start.getUTCMonth() + 1,
  };

  const [plan, budgets, usage] = await Promise.allSettled([
    kind === "enterprise" ? "enterprise" : kind === "user" ? userPlan(token) : orgPlan(token, org),
    kind === "enterprise"
      ? enterpriseBudgets(token, org)
      : kind === "user"
        ? null
        : orgBudgets(token, org),
    kind === "enterprise"
      ? enterpriseBillingUsage(token, org, month)
      : kind === "user"
        ? userBillingUsage(token, org, month)
        : orgBillingUsage(token, org, month),
  ]);

  if (usage.status === "rejected") {
    const refused = usage.reason instanceof GitHubAccessError;

    if (refused && fallback) return pollInstallation(db, await fallback(), installation, now);

    // A personal account reads with its owner's token, which GitHub rejects once it expires or
    // is revoked: the owner has to sign in again.
    const signedOut =
      kind === "user" && usage.reason instanceof GitHubError && usage.reason.status === 401;

    await recordFailure(
      db,
      installation.id,
      signedOut
        ? "sign_in_needed"
        : refused
          ? enterprise
            ? "enterprise_permission"
            : "missing_permission"
          : "error",
      usage.reason,
      now,
      { plan: plan.status === "fulfilled" ? plan.value : undefined },
    );

    // A refusal or a signed-out owner is the account's setup, not a fault: it's recorded above, the
    // dashboard says how to fix it, and the poll backs off (REFUSED_RETRY_MS). Only unexpected
    // failures log.
    if (!refused && !signedOut) logFailure(installation.id, usage.reason);

    return;
  }

  const items = cycleItems(usage.value, start, enterprise);
  const rows = aggregate(items);

  // Linked first: the enterprise's repo privacy comes from its orgs' installs.
  if (enterprise)
    await linkEnterpriseOrganizations(
      db,
      installation.id,
      usage.value.flatMap((item) => (item.organizationName ? [item.organizationName] : [])),
    );
  const usageTable = schema.actionsUsage;

  const [privacy, stored] = await Promise.all([
    enterprise ? enterpriseRepoPrivacy(db, installation.id) : repoPrivacy(db, installation.id, org),
    db
      .select({
        repositoryName: usageTable.repositoryName,
        sku: usageTable.sku,
        unitType: usageTable.unitType,
        quantity: usageTable.quantity,
        grossAmount: usageTable.grossAmount,
        netAmount: usageTable.netAmount,
      })
      .from(usageTable)
      .where(and(eq(usageTable.installationId, installation.id), eq(usageTable.cycleStart, start))),
  ]);

  const totals = cycleTotals(rows, privacy);

  // A plan or budget read failing keeps what the last poll found rather than blanking it.
  const billing = {
    checkedAt: now,
    readAt: now,
    failure: null,
    error: null,
    ...(plan.status === "fulfilled" ? { plan: plan.value } : {}),
    ...(budgets.status === "fulfilled" && budgets.value
      ? actionsBudget(budgets.value, enterprise ? "enterprise" : "organization")
      : {}),
  };

  // GitHub sends the whole month on every poll, so nothing needs a backfill, and a day GitHub
  // revises later is picked up on the next poll. Only rows that changed since the last poll are
  // written, and rows GitHub no longer reports deleted: most polls find most repos as they were.
  // Sent straight to D1 rather than through Drizzle's batch, which can't carry a raw statement.
  const { changed, gone } = changedRows(
    stored,
    rows,
    (row) => JSON.stringify([row.repositoryName, row.sku]),
    ["unitType", "quantity", "grossAmount", "netAmount"],
  );

  const d1 = db.$client;
  const cycle = [installation.id, start.getTime()];
  await d1.batch([
    ...jsonStatements(
      d1,
      `DELETE FROM actions_usage WHERE installation_id = ?1 AND cycle_start = ?2
        AND (repository_name, sku) IN
          (SELECT value ->> 'repositoryName', value ->> 'sku' FROM json_each(?3))`,
      gone,
      cycle,
    ),
    ...jsonStatements(
      d1,
      `INSERT INTO actions_usage (installation_id, cycle_start, repository_name, sku,
        unit_type, quantity, gross_amount, net_amount, created_at, updated_at)
      SELECT ?1, ?2, value ->> 'repositoryName', value ->> 'sku', value ->> 'unitType',
        value ->> 'quantity', value ->> 'grossAmount', value ->> 'netAmount', ?3, ?3
      FROM json_each(?4) WHERE true
      ON CONFLICT (installation_id, cycle_start, repository_name, sku) DO UPDATE SET
        unit_type = excluded.unit_type, quantity = excluded.quantity,
        gross_amount = excluded.gross_amount, net_amount = excluded.net_amount,
        updated_at = excluded.updated_at`,
      changed,
      [...cycle, now.getTime()],
    ),
    prepare(
      db,
      db.insert(schema.actionsUsageReading).values({
        installationId: installation.id,
        readAt: now,
        cycleStart: start,
        ...totals,
      }),
    ),
    prepare(
      db,
      db
        .insert(schema.actionsBilling)
        .values({ installationId: installation.id, ...billing })
        .onConflictDoUpdate({
          target: schema.actionsBilling.installationId,
          set: { ...billing, updatedAt: now },
        }),
    ),
  ]);

  await saveDays(db, installation.id, dailyMinutes(items, privacy));

  // GitHub billed overage: the account went past its included minutes. The Activity log says so
  // once per cycle, and the dashboard shows a banner while netAmount stays above 0 (#117).
  if (totals.netAmount > 0 && installation.workspaceId)
    await recordOverage(db, {
      workspaceId: installation.workspaceId,
      installationId: installation.id,
      account: org,
      cycleStart: start,
      netAmount: totals.netAmount,
    });
}

// Replaces the installation's daily minutes with this cycle's, writing only the days that changed.
// Older cycles' days go. Apart from the poll's main batch so a missing actions_usage_day (code
// deployed before its migration, which both run on merge) can't fail the poll. TODO: fold into the
// main batch once migrated.
async function saveDays(db: Db, installationId: number, days: DayUsage[]) {
  const d1 = db.$client;
  const table = schema.actionsUsageDay;

  try {
    const stored = await db
      .select({ day: table.day, usedMinutes: table.usedMinutes })
      .from(table)
      .where(eq(table.installationId, installationId));

    const { changed, gone } = changedRows(stored, days, (row) => row.day, ["usedMinutes"]);

    const statements = [
      ...jsonStatements(
        d1,
        `DELETE FROM actions_usage_day WHERE installation_id = ?1
          AND day IN (SELECT value ->> 'day' FROM json_each(?2))`,
        gone,
        [installationId],
      ),
      ...jsonStatements(
        d1,
        `INSERT INTO actions_usage_day (installation_id, day, used_minutes)
        SELECT ?1, value ->> 'day', value ->> 'usedMinutes' FROM json_each(?2) WHERE true
        ON CONFLICT (installation_id, day) DO UPDATE SET used_minutes = excluded.used_minutes`,
        changed,
        [installationId],
      ),
    ];

    if (statements.length) await d1.batch(statements);
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
}

// The cycle's daily minutes, oldest first. None before the table exists.
async function readDays(db: Db, installationId: number, start: Date): Promise<DayUsage[]> {
  return db
    .select({ day: schema.actionsUsageDay.day, usedMinutes: schema.actionsUsageDay.usedMinutes })
    .from(schema.actionsUsageDay)
    .where(
      and(
        eq(schema.actionsUsageDay.installationId, installationId),
        gte(schema.actionsUsageDay.day, dayOf(start)),
      ),
    )
    .orderBy(asc(schema.actionsUsageDay.day))
    .catch((error: unknown) => {
      if (isMissingTable(error)) return [];
      throw error;
    });
}

type UsageRow = Omit<
  typeof schema.actionsUsage.$inferInsert,
  "id" | "installationId" | "cycleStart" | "createdAt" | "updatedAt"
>;

type CycleItem = BillingUsageItem & { repositoryName: string };

// The cycle's Actions items. An enterprise's span orgs, so their repos are named "org/repo".
function cycleItems(items: BillingUsageItem[], start: Date, enterprise: boolean): CycleItem[] {
  return items
    .filter(
      (item) => item.product.toLowerCase() === "actions" && item.date.slice(0, 10) >= dayOf(start),
    )
    .map((item) => ({
      ...item,
      repositoryName:
        enterprise && item.organizationName && item.repositoryName
          ? `${item.organizationName}/${item.repositoryName}`
          : (item.repositoryName ?? ""),
    }));
}

// The cycle's Actions rows, summed over its days per repo and SKU.
function aggregate(items: CycleItem[]): UsageRow[] {
  const rows = new Map<string, UsageRow>();

  for (const item of items) {
    const { repositoryName } = item;
    const key = JSON.stringify([repositoryName, item.sku]);

    const row = rows.get(key) ?? {
      repositoryName,
      sku: item.sku,
      unitType: item.unitType,
      quantity: 0,
      grossAmount: 0,
      netAmount: 0,
    };

    row.quantity += item.quantity;
    row.grossAmount += item.grossAmount;
    row.netAmount += item.netAmount;
    rows.set(key, row);
  }

  return [...rows.values()];
}

// Repo name (lowercased) to whether it's private, from the installation's mirrored repos.
async function repoPrivacy(db: Db, installationId: number, org: string) {
  const repos = await db
    .select({
      fullName: schema.githubRepository.fullName,
      private: schema.githubRepository.private,
    })
    .from(schema.githubRepository)
    .where(eq(schema.githubRepository.installationId, installationId));

  const prefix = `${org.toLowerCase()}/`;

  return new Map(
    repos
      .filter((repo) => repo.fullName.toLowerCase().startsWith(prefix))
      .map((repo) => [repo.fullName.slice(prefix.length).toLowerCase(), repo.private]),
  );
}

// "org/repo" (lowercased) to whether it's private, from the installs of an enterprise's orgs.
async function enterpriseRepoPrivacy(db: Db, installationId: number) {
  const repos = await db
    .select({
      fullName: schema.githubRepository.fullName,
      private: schema.githubRepository.private,
    })
    .from(schema.githubEnterpriseOrganization)
    .innerJoin(
      schema.githubInstallation,
      and(
        eq(schema.githubInstallation.accountId, schema.githubEnterpriseOrganization.organizationId),
        eq(schema.githubInstallation.accountType, "Organization"),
      ),
    )
    .innerJoin(
      schema.githubRepository,
      eq(schema.githubRepository.installationId, schema.githubInstallation.id),
    )
    .where(eq(schema.githubEnterpriseOrganization.enterpriseInstallationId, installationId));

  return new Map(repos.map((repo) => [repo.fullName.toLowerCase(), repo.private]));
}

// Runner minutes count toward the quota only in private repos. A repo we don't mirror (a
// select-repos install) counts as private, so a gap never hides usage.
const countsTowardQuota = (
  row: Pick<UsageRow, "repositoryName" | "unitType">,
  privacy: Map<string, boolean>,
) =>
  row.unitType.toLowerCase() === "minutes" &&
  privacy.get(row.repositoryName.toLowerCase()) !== false;

// Each day's quota minutes, for the run-out projection.
function dailyMinutes(items: CycleItem[], privacy: Map<string, boolean>): DayUsage[] {
  const days = new Map<string, number>();

  for (const item of items) {
    if (!countsTowardQuota(item, privacy)) continue;
    const day = item.date.slice(0, 10);
    days.set(day, (days.get(day) ?? 0) + item.grossAmount);
  }

  return [...days].map(([day, gross]) => ({
    day,
    usedMinutes: round(gross / LINUX_MINUTE_USD, 1),
  }));
}

function cycleTotals(
  rows: Pick<UsageRow, "repositoryName" | "unitType" | "grossAmount" | "netAmount">[],
  privacy: Map<string, boolean>,
) {
  let grossAmount = 0;
  let netAmount = 0;

  for (const row of rows) {
    netAmount += row.netAmount;

    if (countsTowardQuota(row, privacy)) grossAmount += row.grossAmount;
  }

  return {
    usedMinutes: round(grossAmount / LINUX_MINUTE_USD, 1),
    grossAmount: round(grossAmount, 4),
    netAmount: round(netAmount, 4),
  };
}

// The account's own Actions budget: its scope, covering the whole Actions product.
function actionsBudget(budgets: BillingBudget[], scope: "organization" | "enterprise") {
  const budget = budgets.find(
    (b) =>
      b.scope === scope &&
      b.type === "ProductPricing" &&
      b.skus.some((sku) => sku.toLowerCase() === "actions"),
  );

  return {
    budgetAmount: budget?.amount ?? null,
    budgetPreventFurtherUsage: budget?.preventFurtherUsage ?? null,
  };
}

async function recordFailure(
  db: Db,
  installationId: number,
  failure: "missing_permission" | "enterprise_permission" | "sign_in_needed" | "error",
  error: unknown,
  now: Date,
  fields: { plan?: string | null } = {},
) {
  const values = {
    checkedAt: now,
    failure,
    error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
    ...(fields.plan !== undefined ? { plan: fields.plan } : {}),
  };

  await db
    .insert(schema.actionsBilling)
    .values({ installationId, ...values })
    .onConflictDoUpdate({
      target: schema.actionsBilling.installationId,
      set: { ...values, updatedAt: now },
    });
}

// The poll runs again next cycle, so a GitHub blip or D1 shedding load is a warning. The failure is
// also recorded on the account, so the dashboard says why its usage is stale.
function logFailure(installationId: number, error: unknown) {
  (isTransient(error) ? log.warn : log.error)(
    "provider.actions_usage_failed",
    "actions usage poll failed",
    {
      installationId,
      error,
    },
  );
}

/** One installation's usage this cycle, or null when there's no such installation. */
export async function accountUsage(
  db: Db,
  installationId: number,
  now = new Date(),
  { withProjection = false } = {},
): Promise<AccountUsage | null> {
  const [installation] = await db
    .select({
      id: schema.githubInstallation.id,
      accountId: schema.githubInstallation.accountId,
      accountLogin: schema.githubInstallation.accountLogin,
      accountType: schema.githubInstallation.accountType,
      billing: schema.actionsBilling,
      spendInstallationId: schema.spendInstallation.installationId,
      spendSuspendedAt: schema.spendInstallation.suspendedAt,
      enterpriseInstallationId: schema.githubEnterpriseOrganization.enterpriseInstallationId,
    })
    .from(schema.githubInstallation)
    .leftJoin(
      schema.actionsBilling,
      eq(schema.actionsBilling.installationId, schema.githubInstallation.id),
    )
    .leftJoin(
      schema.spendInstallation,
      eq(schema.spendInstallation.accountId, schema.githubInstallation.accountId),
    )
    .leftJoin(
      schema.githubEnterpriseOrganization,
      and(
        eq(schema.githubEnterpriseOrganization.organizationId, schema.githubInstallation.accountId),
        eq(schema.githubInstallation.accountType, "Organization"),
      ),
    )
    .where(eq(schema.githubInstallation.id, installationId))
    .limit(1);

  if (!installation) return null;
  const enterprise = installation.accountType === "Enterprise";

  const spendApp = isPersonal(installation)
    ? null
    : installation.spendInstallationId !== null && !installation.spendSuspendedAt;

  // An org in an enterprise we read is judged against the enterprise's shared minutes.
  if (installation.enterpriseInstallationId !== null) {
    // The org's own share is only read for the dashboard, alongside the enterprise's.
    const [shared, orgUsedMinutes] = await Promise.all([
      accountUsage(db, installation.enterpriseInstallationId, now, { withProjection }),
      withProjection
        ? orgShareOfEnterprise(
            db,
            installation.enterpriseInstallationId,
            installation.accountLogin,
            cycleStart(now),
          )
        : undefined,
    ]);

    if (shared)
      return {
        ...shared,
        installationId,
        accountLogin: installation.accountLogin,
        accountType: installation.accountType,
        spendApp,
        enterprise: shared.accountLogin,
        ...(orgUsedMinutes !== undefined && { orgUsedMinutes }),
      };
  }

  const start = cycleStart(now);
  const billing = installation.billing;
  const plan = billing?.plan ?? null;
  const readThisCycle = !!billing?.readAt && billing.readAt >= start;

  const [totals, readings, days] = await Promise.all([
    // An enterprise's report spans every org's repos, so its routing reads take the totals the
    // last poll worked out rather than adding them up again on every job.
    enterprise ? latestTotals(db, installationId, start) : currentTotals(db, installation, start),
    db
      .select({
        readAt: schema.actionsUsageReading.readAt,
        usedMinutes: schema.actionsUsageReading.usedMinutes,
      })
      .from(schema.actionsUsageReading)
      .where(
        and(
          eq(schema.actionsUsageReading.installationId, installationId),
          eq(schema.actionsUsageReading.cycleStart, start),
          gte(schema.actionsUsageReading.readAt, new Date(now.getTime() - BURN_WINDOW_MS)),
        ),
      )
      .orderBy(asc(schema.actionsUsageReading.readAt)),
    withProjection ? readDays(db, installationId, start) : null,
  ]);

  const reason: AccountUsageReason | null = billing?.failure
    ? (billing.failure as AccountUsageReason)
    : !readThisCycle
      ? "not_read_yet"
      : enterprise
        ? null
        : plan && ENTERPRISE_PLANS.has(plan)
          ? "enterprise"
          : !plan || !(plan in PLAN_QUOTA_MINUTES)
            ? "unknown_plan"
            : null;

  const quotaMinutes = enterprise
    ? ENTERPRISE_QUOTA_MINUTES
    : plan
      ? (PLAN_QUOTA_MINUTES[plan] ?? null)
      : null;

  return {
    installationId,
    accountLogin: installation.accountLogin,
    accountType: installation.accountType,
    status: reason ? "not_available" : "ok",
    reason,
    plan,
    quotaMinutes,
    ...totals,
    burnRatePerHour: burnRate(readings),
    budget:
      billing?.budgetAmount != null
        ? {
            amountUsd: billing.budgetAmount,
            preventFurtherUsage: billing.budgetPreventFurtherUsage ?? false,
          }
        : null,
    cycleStart: start.toISOString(),
    readAt: billing?.readAt?.toISOString() ?? null,
    spendApp,
    enterprise: null,
    ...(days && {
      projection: reason
        ? null
        : projectMinutes({
            days,
            usedMinutes: totals.usedMinutes,
            quotaMinutes,
            cycleStart: start,
            now,
          }),
    }),
  };
}

// The cycle's totals, added up from its stored rows.
async function currentTotals(
  db: Db,
  installation: { id: number; accountLogin: string },
  start: Date,
) {
  const [rows, privacy] = await Promise.all([
    db
      .select()
      .from(schema.actionsUsage)
      .where(
        and(
          eq(schema.actionsUsage.installationId, installation.id),
          eq(schema.actionsUsage.cycleStart, start),
        ),
      ),
    repoPrivacy(db, installation.id, installation.accountLogin),
  ]);

  return cycleTotals(rows, privacy);
}

// An org's own minutes in its enterprise's report this cycle: the enterprise's rows for the org's
// repos, which the poll names "org/repo" (cycleItems).
async function orgShareOfEnterprise(
  db: Db,
  enterpriseInstallationId: number,
  orgLogin: string,
  start: Date,
) {
  const [rows, privacy] = await Promise.all([
    db
      .select({
        repositoryName: schema.actionsUsage.repositoryName,
        unitType: schema.actionsUsage.unitType,
        grossAmount: schema.actionsUsage.grossAmount,
        netAmount: schema.actionsUsage.netAmount,
      })
      .from(schema.actionsUsage)
      .where(
        and(
          eq(schema.actionsUsage.installationId, enterpriseInstallationId),
          eq(schema.actionsUsage.cycleStart, start),
          sql`lower(${schema.actionsUsage.repositoryName}) like ${`${orgLogin.toLowerCase()}/%`}`,
        ),
      ),
    // The same privacy the enterprise's own totals use, keyed by "org/repo".
    enterpriseRepoPrivacy(db, enterpriseInstallationId),
  ]);

  return cycleTotals(rows, privacy).usedMinutes;
}

// The cycle's totals as the last successful poll stored them.
async function latestTotals(db: Db, installationId: number, start: Date) {
  const [reading] = await db
    .select({
      usedMinutes: schema.actionsUsageReading.usedMinutes,
      grossAmount: schema.actionsUsageReading.grossAmount,
      netAmount: schema.actionsUsageReading.netAmount,
    })
    .from(schema.actionsUsageReading)
    .where(
      and(
        eq(schema.actionsUsageReading.installationId, installationId),
        eq(schema.actionsUsageReading.cycleStart, start),
      ),
    )
    .orderBy(desc(schema.actionsUsageReading.readAt))
    .limit(1);

  return reading ?? { usedMinutes: 0, grossAmount: 0, netAmount: 0 };
}

// A refresh reads an account again only when its last read is older than this, so repeated clicks
// cost GitHub nothing.
export const REFRESH_MIN_MS = 60_000;

/**
 * Read the workspace's account again now, rather than waiting for the 15-minute poll, along with
 * its enterprise's: the one it's linked to, or for an enterprise org not linked yet, every enterprise
 * install (one just installed, or one whose report didn't name the org last time). Accounts read in
 * the last minute are skipped.
 */
export async function refreshWorkspaceUsage(env: Env, workspaceId: string, now = new Date()) {
  const db = createDb(env.DB);

  const [org] = await db
    .select({
      id: schema.githubInstallation.id,
      accountId: schema.githubInstallation.accountId,
      accountLogin: schema.githubInstallation.accountLogin,
      accountType: schema.githubInstallation.accountType,
      workspaceId: schema.workspace.id,
      plan: schema.actionsBilling.plan,
      enterpriseInstallationId: schema.githubEnterpriseOrganization.enterpriseInstallationId,
    })
    .from(schema.workspace)
    .innerJoin(
      schema.githubInstallation,
      eq(schema.githubInstallation.id, schema.workspace.installationId),
    )
    .leftJoin(
      schema.actionsBilling,
      eq(schema.actionsBilling.installationId, schema.githubInstallation.id),
    )
    .leftJoin(
      schema.githubEnterpriseOrganization,
      eq(schema.githubEnterpriseOrganization.organizationId, schema.githubInstallation.accountId),
    )
    .where(and(eq(schema.workspace.id, workspaceId), isNull(schema.githubInstallation.suspendedAt)))
    .limit(1);

  if (!org) return;

  const enterpriseIds =
    org.enterpriseInstallationId !== null
      ? [org.enterpriseInstallationId]
      : org.plan && ENTERPRISE_PLANS.has(org.plan)
        ? (
            await db
              .select({ id: schema.githubInstallation.id })
              .from(schema.githubInstallation)
              .where(
                and(
                  eq(schema.githubInstallation.accountType, "Enterprise"),
                  isNull(schema.githubInstallation.suspendedAt),
                ),
              )
          ).map((row) => row.id)
        : [];

  const enterprises = enterpriseIds.length
    ? await db
        .select({
          id: schema.githubInstallation.id,
          accountId: schema.githubInstallation.accountId,
          accountLogin: schema.githubInstallation.accountLogin,
          accountType: schema.githubInstallation.accountType,
        })
        .from(schema.githubInstallation)
        .where(inArray(schema.githubInstallation.id, enterpriseIds))
    : [];

  const accounts: UsageAccount[] = [
    {
      id: org.id,
      accountId: org.accountId,
      accountLogin: org.accountLogin,
      accountType: org.accountType,
      workspaceId: org.workspaceId,
    },
    ...enterprises.map((enterprise) => ({ ...enterprise, workspaceId: null })),
  ];

  const checked = await db
    .select({
      id: schema.actionsBilling.installationId,
      at: schema.actionsBilling.checkedAt,
    })
    .from(schema.actionsBilling)
    .where(
      inArray(
        schema.actionsBilling.installationId,
        accounts.map((account) => account.id),
      ),
    );

  const fresh = new Set(
    checked.filter((row) => now.getTime() - row.at.getTime() < REFRESH_MIN_MS).map((row) => row.id),
  );

  // Enterprises first: reading one links its orgs, which the org's own read doesn't need but the
  // page's next read does.
  for (const account of accounts.reverse())
    if (!fresh.has(account.id)) await pollAccount(env, account, now);
}

/** Every installation in the workspace, for GET /api/usage/actions. */
export async function workspaceActionsUsage(db: Db, workspaceId: string, now = new Date()) {
  const installations = await db
    .select({ id: schema.githubInstallation.id })
    .from(schema.githubInstallation)
    .innerJoin(schema.workspace, eq(schema.workspace.installationId, schema.githubInstallation.id))
    .where(eq(schema.workspace.id, workspaceId))
    .orderBy(asc(schema.githubInstallation.accountLogin));

  const accounts = await Promise.all(
    installations.map((installation) =>
      accountUsage(db, installation.id, now, { withProjection: true }),
    ),
  );

  return { accounts: accounts.filter((account) => account !== null) };
}

// Minutes per hour between the first and last reading in the window. Billing arrives in bursts, so
// this smooths over the window rather than looking at the last step.
export function burnRate(readings: { readAt: Date; usedMinutes: number }[]) {
  if (readings.length < 2) return null;
  const first = readings[0]!;
  const last = readings[readings.length - 1]!;
  const span = last.readAt.getTime() - first.readAt.getTime();

  if (span < MIN_BURN_SPAN_MS) return null;

  return round(Math.max(0, last.usedMinutes - first.usedMinutes) / (span / HOUR_MS), 1);
}

const round = (value: number, digits: number) => {
  const factor = 10 ** digits;

  return Math.round(value * factor) / factor;
};
