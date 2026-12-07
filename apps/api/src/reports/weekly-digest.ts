/**
 * The weekly CI digest: on Mondays, each workspace's owners and admins get an email about its CI
 * last week (Monday to Sunday, UTC): minutes, runs, how many jobs passed and spend at list prices
 * against the week before, minutes a day by provider, and up to four things that changed.
 *
 * The daily digest cron (src/effect/scheduled.ts) queues one installation task per workspace that finished a
 * job last week, so each workspace's reads run in their own invocation. Everything is read first
 * and the emails go last, so a task that throws and retries hasn't sent anything yet. Nothing is
 * stored. People turn it off in Account settings › Email, for all their workspaces or one, or for one
 * workspace from the email's unsubscribe link.
 */
import type {
  DigestAllowance,
  DigestChange,
  DigestLimit,
  DigestProvider,
  UnreadGitHubMinutes,
  WeeklyDigestInput,
} from "@kinhin-relay/email";
import { isUnreadReason } from "@kinhin-relay/email";
import { providerName, providerOfEnvironment } from "@kinhin-relay/providers";
import { and, eq, gte, isNull, lt, sql } from "drizzle-orm";
import { type Db, createDb, schema } from "../db/index.ts";
import { workspaceRecipients } from "../notifications.ts";
import { sendEmail } from "../email.ts";
import type { Env } from "../env.ts";
import { enqueueInstallationTasks } from "../github/installation-queue.ts";
import { workspaceActionsUsage } from "../providers/minutes/actions-billing.ts";
import { blacksmithMinutes } from "../providers/minutes/blacksmith-minutes.ts";
import { workspacesLimitingGitHubMinutes } from "../routing/runner-orders.ts";
import { checklaneMinutes } from "../providers/minutes/checklane-minutes.ts";
import {
  type GroundboxReading,
  groundboxMinutesView,
  readGroundboxAccount,
} from "../providers/connections/groundbox-account.ts";
import { currentProviders, isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { DAY_MS, utcDay } from "../time.ts";
import { unsubscribeUrl } from "../unsubscribe.ts";
import { breakdown } from "./breakdown.ts";
import { providersOverview } from "./provider-report.ts";
import { type Window, withPrior } from "./report-window.ts";

const WEEK_MS = 7 * DAY_MS;

// At most this many lines under "What changed".
const MAX_CHANGES = 4;

// A workflow "fails more often" with at least this many failed jobs, and twice the week before.
const MIN_FAILURES = 5;

// A workflow "takes more minutes per run" with this many runs both weeks, a quarter more per run
// and at least a minute more.
const MIN_RUNS = 10;
const HEAVIER_SHARE = 1.25;
const HEAVIER_MINUTES = 1;

// Enough workflows that the week before still finds the busy ones.
const WORKFLOW_ROWS = 100;

/** The digest's content, before the links each recipient's email adds. */
export type WeeklyDigest = Omit<WeeklyDigestInput, "usageUrl" | "settingsUrl" | "unsubscribeUrl">;

/** Last week, Monday to Monday UTC, for a cron run at `at`; null unless `at` is a Monday. */
export function digestWeek(at: Date): Window | null {
  if (at.getUTCDay() !== 1) return null;
  const to = utcDay(at.getTime());

  return { from: to - WEEK_MS, to };
}

const monthDay = (ms: number, withMonth: boolean) =>
  new Date(ms).toLocaleDateString("en-US", {
    timeZone: "UTC",
    ...(withMonth ? { month: "short" } : {}),
    day: "numeric",
  });

/** "Nov 23 – 29", or "Nov 30 – Dec 6" across a month. */
export function periodLabel({ from, to }: Window) {
  const last = to - DAY_MS;
  const sameMonth = new Date(from).getUTCMonth() === new Date(last).getUTCMonth();

  return `${monthDay(from, true)} – ${monthDay(last, !sameMonth)}`;
}

const dateLabel = (iso: string) => monthDay(Date.parse(iso), true);

/** On Mondays, queues a digest for each workspace that finished a job last week. */
export async function enqueueWeeklyDigests(env: Env, at: Date) {
  const week = digestWeek(at);

  if (!week) return;
  const db = createDb(env.DB);
  const job = schema.jobTiming;

  const workspaces = await db
    .select({ id: schema.workspace.id })
    .from(schema.workspace)
    .where(
      sql`exists (select 1 from ${job} where ${job.installationId} = ${schema.workspace.installationId}
        and ${job.completedAt} >= ${week.from} and ${job.completedAt} < ${week.to})`,
    );

  await enqueueInstallationTasks(
    env,
    workspaces.map(({ id }) => ({ kind: "weekly-digest", workspaceId: id, from: week.from })),
  );
}

/** Reads one workspace's week and emails it to the owners and admins who want it. */
export async function sendWeeklyDigest(env: Env, workspaceId: string, from: number) {
  const db = createDb(env.DB);

  const [workspace] = await db
    .select({ name: schema.workspace.name, slug: schema.workspace.slug })
    .from(schema.workspace)
    .where(eq(schema.workspace.id, workspaceId));

  if (!workspace) return;
  const recipients = await workspaceRecipients(db, workspaceId, "weekly-digest");

  if (!recipients.length) return;

  const digest = await collectWeeklyDigest(
    db,
    workspaceId,
    workspace.name,
    { from, to: from + WEEK_MS },
    Date.now(),
    () => readGroundboxAccount(env, db, workspaceId),
  );

  if (!digest) return;

  // Everything that can throw happens before the first email goes out, so a retried task never
  // emails anyone twice: sendEmail logs its own failures rather than throwing.
  const unsubscribeUrls = await Promise.all(
    recipients.map(({ userId }) => unsubscribeUrl(env, userId, workspaceId, "weekly-digest")),
  );

  // The recipients already left out anyone who turned it off, so sendEmail needn't check again.
  await Promise.all(
    recipients.map(({ email }, i) =>
      sendEmail(env, {
        to: email,
        template: "weekly-digest",
        context: { ...digest, slug: workspace.slug, unsubscribeUrl: unsubscribeUrls[i] },
      }),
    ),
  );
}

const passedShare = ({ jobs, failures }: { jobs: number; failures: number }) =>
  jobs ? ((jobs - failures) / jobs) * 100 : null;

/** Where a breakdown's provider key ran: own machines, Cloudflare's container, or a provider. */
const providerId = (key: string) =>
  key === "container" ? "cloudflare" : providerOfEnvironment(`${key}:`, isCatalogProvider);

function nameOf(id: string) {
  if (id === "machine") return "Your machines";

  if (id === "other") return "Other";

  return currentProviders().find((p) => p.id === id)?.name ?? providerName(id);
}

/** The digest for one workspace's `week`, or null when it ran no jobs. */
export async function collectWeeklyDigest(
  db: Db,
  workspaceId: string,
  workspace: string,
  week: Window,
  now = Date.now(),
  // Groundbox's free minutes are read live with the workspace's token, so only the send passes it.
  readGroundbox: () => Promise<GroundboxReading> = async () => ({
    ok: false,
    reason: "not_connected",
  }),
): Promise<WeeklyDigest | null> {
  const { prior } = withPrior(week);
  const decisions = schema.routeDecision;

  const [byProvider, workflows, priorWorkflows, spend, priorSpend, [unroutable], actions, limits] =
    await Promise.all([
      breakdown(db, workspaceId, week, { by: "provider", perDay: true, limit: 100, now }),
      breakdown(db, workspaceId, week, { by: "workflow", limit: WORKFLOW_ROWS, now }),
      breakdown(db, workspaceId, prior, { by: "workflow", limit: WORKFLOW_ROWS, now }),
      providersOverview(db, workspaceId, withPrior(week), null, now),
      providersOverview(db, workspaceId, withPrior(prior), null, now),
      db
        .select({ jobs: sql<number>`count(*)` })
        .from(decisions)
        .where(
          and(
            eq(decisions.workspaceId, workspaceId),
            isNull(decisions.step),
            gte(decisions.createdAt, new Date(week.from)),
            lt(decisions.createdAt, new Date(week.to)),
          ),
        ),
      // GitHub's minutes are a nice-to-have here: a failed read leaves the line out.
      workspaceActionsUsage(db, workspaceId, new Date(now)).catch(() => ({ accounts: [] })),
      limitsReached(db, workspaceId, week),
    ]);

  if (!byProvider.total.jobs) return null;

  const [allowances, unreadMinutes] = await Promise.all([
    includedMinutes(db, workspaceId, actions.accounts, readGroundbox, now),
    unreadGitHubMinutes(db, workspaceId, actions.accounts),
  ]);

  const costOf = new Map(spend.providers.map((p) => [p.provider, p]));
  const providers = new Map<string, DigestProvider>();

  for (const row of byProvider.rows) {
    const id = providerId(row.key);
    const seen = providers.get(id);
    const perDay = row.perDay?.minutes ?? [];

    if (seen) {
      seen.minutes += row.minutes;
      seen.perDay = seen.perDay.map((m, i) => m + (perDay[i] ?? 0));
      continue;
    }

    const priced = costOf.get(id);
    providers.set(id, {
      id,
      name: nameOf(id),
      minutes: row.minutes,
      perDay,
      // Own machines cost nothing; a provider none of whose runners has a price shows no spend.
      spend:
        id === "machine" ? 0 : priced && priced.unpricedJobs < priced.jobs ? priced.cost : null,
    });
  }

  const total = (report: typeof spend) => report.providers.reduce((sum, p) => sum + p.cost, 0);
  const before = priorWorkflows.total;

  return {
    workspace,
    period: periodLabel(week),
    minutes: byProvider.total.minutes,
    runs: workflows.total.runs ?? 0,
    passed: passedShare(byProvider.total),
    spend: total(spend),
    prior: before.jobs
      ? {
          minutes: before.minutes,
          runs: before.runs ?? 0,
          passed: passedShare(before),
          spend: total(priorSpend),
        }
      : null,
    dayLabels: (byProvider.days ?? []).map((day) =>
      new Date(day).toLocaleDateString("en-US", { timeZone: "UTC", weekday: "narrow" }),
    ),
    providers: [...providers.values()].sort((a, b) => b.minutes - a.minutes),
    allowances,
    unreadMinutes,
    limits,
    changes: digestChanges({
      actions: actions.accounts,
      workflows: workflows.rows,
      priorWorkflows: priorWorkflows.rows,
      unroutable: Number(unroutable?.jobs ?? 0),
    }),
    workflows: workflows.rows.slice(0, 3).map((row) => ({
      name: row.key,
      repository: row.repository ?? "",
      minutes: row.minutes,
    })),
  };
}

/**
 * GitHub accounts whose minutes can't be read for a reason someone has to fix, when a GitHub step
 * has a minutes limit: the Router lets jobs through while it can't judge the limit, so the digest
 * says so rather than leaving the account's line out.
 */
async function unreadGitHubMinutes(
  db: Db,
  workspaceId: string,
  github: ActionsAccount[],
): Promise<UnreadGitHubMinutes[]> {
  const unread = github.flatMap(({ accountLogin, accountType, reason }) =>
    isUnreadReason(reason) ? [{ account: accountLogin, accountType, reason }] : [],
  );

  if (!unread.length) return [];
  const limited = await workspacesLimitingGitHubMinutes(db, [workspaceId]);

  return limited.has(workspaceId) ? unread : [];
}

/**
 * Each provider's included minutes this month so far, where we can count them: GitHub's per
 * account from the billing poll, and the free minutes of Blacksmith, Groundbox and Checklane from
 * the workspace's connections. Providers it hasn't used this month are left out. A read that fails
 * leaves its provider out, since this is context, not the week's numbers.
 */
async function includedMinutes(
  db: Db,
  workspaceId: string,
  github: ActionsAccount[],
  readGroundbox: () => Promise<GroundboxReading>,
  now: number,
): Promise<DigestAllowance[]> {
  const counted = github.filter((a) => a.status === "ok" && a.quotaMinutes);

  const allowances: DigestAllowance[] = counted.map((account) => ({
    name: counted.length > 1 ? `GitHub · ${account.accountLogin}` : "GitHub",
    used: account.usedMinutes,
    included: account.quotaMinutes!,
    // GitHub bills an account past its quota; netAmount says so even when usage lags.
    billed: account.usedMinutes >= account.quotaMinutes! || account.netAmount > 0,
  }));

  const [installation] = await db
    .select({ id: schema.workspace.installationId })
    .from(schema.workspace)
    .where(eq(schema.workspace.id, workspaceId));

  const others = await Promise.all(
    [
      blacksmithMinutes(db, workspaceId, now).then((usage) => ["blacksmith", usage] as const),
      readGroundbox().then((reading) => ["groundbox", groundboxMinutesView(reading, now)] as const),
      installation?.id
        ? checklaneMinutes(db, installation.id, now).then((usage) => ["checklane", usage] as const)
        : null,
    ].map((read) => read?.catch(() => null) ?? null),
  );

  for (const read of others) {
    if (!read) continue;
    const [id, usage] = read;

    if (usage.status !== "ok" || !usage.quotaMinutes || usage.usedMinutes < 1) continue;
    allowances.push({
      name: nameOf(id),
      used: usage.usedMinutes,
      included: usage.quotaMinutes,
      billed: usage.usedMinutes >= usage.quotaMinutes,
    });
  }

  return allowances;
}

/**
 * Jobs that passed a provider in the runner order last week because of a limit on its step (or
 * its plan's job starts), by provider and kind, most jobs first.
 */
async function limitsReached(db: Db, workspaceId: string, week: Window): Promise<DigestLimit[]> {
  const decisions = schema.routeDecision;
  const reason = sql`json_extract(skip.value, '$.reason')`;

  const rows = await db
    .select({
      key: sql<string>`json_extract(skip.value, '$.key')`,
      kind: sql<DigestLimit["kind"]>`case ${reason}
        when 'spend_limit' then 'spend' when 'start_limit' then 'starts' else 'minutes' end`,
      jobs: sql<number>`count(distinct ${decisions}.id)`,
    })
    .from(sql`${decisions}, json_each(${decisions.skipped}) as skip`)
    .where(
      and(
        eq(decisions.workspaceId, workspaceId),
        gte(decisions.createdAt, new Date(week.from)),
        lt(decisions.createdAt, new Date(week.to)),
        sql`${reason} in ('minutes_limit', 'minutes_runway', 'spend_limit', 'start_limit')`,
      ),
    )
    .groupBy(sql`1`, sql`2`)
    .orderBy(sql`3 desc`);

  return rows.map((row) => ({ name: nameOf(row.key), kind: row.kind, jobs: Number(row.jobs) }));
}

type WorkflowRow = Awaited<ReturnType<typeof breakdown>>["rows"][number];

type ActionsAccount = Awaited<ReturnType<typeof workspaceActionsUsage>>["accounts"][number];

/**
 * Up to four lines worth acting on, most pressing first: GitHub's included minutes running out,
 * workflows failing more, jobs nothing could take, and workflows taking more minutes per run. Each
 * line's `url` is a dashboard path; the email adds the host and workspace.
 */
export function digestChanges({
  actions,
  workflows,
  priorWorkflows,
  unroutable,
}: {
  actions: Pick<ActionsAccount, "accountLogin" | "usedMinutes" | "quotaMinutes" | "projection">[];
  workflows: WorkflowRow[];
  priorWorkflows: WorkflowRow[];
  unroutable: number;
}): DigestChange[] {
  const changes: DigestChange[] = [];
  const minutes = (n: number) => Math.round(n).toLocaleString("en-US");

  for (const account of actions) {
    const projection = account.projection;

    if (projection?.outlook === "runs_out" && projection.runsOutAt && account.quotaMinutes) {
      changes.push({
        lead: `GitHub minutes run out ${dateLabel(projection.runsOutAt)}.`,
        detail: `${account.accountLogin} used ${minutes(account.usedMinutes)} of ${minutes(account.quotaMinutes)}, and they reset ${dateLabel(projection.resetsAt)}.`,
        url: "/providers/github",
      });
    } else if (projection?.outlook === "over") {
      changes.push({
        lead: "You're past your GitHub included minutes.",
        detail: `GitHub bills ${account.accountLogin}'s jobs on its runners until they reset ${dateLabel(projection.resetsAt)}.`,
        url: "/providers/github",
      });
    }
  }

  const id = (row: WorkflowRow) => `${row.repository}\0${row.key}`;
  const before = new Map(priorWorkflows.map((row) => [id(row), row]));

  const failing = workflows
    .map((row) => ({ row, was: before.get(id(row))?.failures ?? 0 }))
    .filter(({ row, was }) => row.failures >= MIN_FAILURES && row.failures >= 2 * was)
    .sort((a, b) => b.row.failures - b.was - (a.row.failures - a.was))
    .slice(0, 2);

  for (const { row, was } of failing)
    changes.push({
      lead: `${row.key} fails more often.`,
      detail: `${row.failures} failed jobs on ${row.repository}, up from ${was}.`,
      url: "/history",
    });

  if (unroutable > 0)
    changes.push({
      lead: `${unroutable.toLocaleString("en-US")} ${unroutable === 1 ? "job" : "jobs"} couldn't route.`,
      detail: "No runner in your order could take them. Activity shows why.",
      url: "/activity",
    });

  const perRun = (row: WorkflowRow | undefined) =>
    row?.runs && row.runs >= MIN_RUNS ? row.minutes / row.runs : null;

  const [heavier] = workflows
    .map((row) => ({ row, now: perRun(row), was: perRun(before.get(id(row))) }))
    .filter(
      (w): w is { row: WorkflowRow; now: number; was: number } =>
        w.now !== null &&
        w.was !== null &&
        w.now >= w.was * HEAVIER_SHARE &&
        w.now - w.was >= HEAVIER_MINUTES,
    )
    .sort((a, b) => b.now - b.was - (a.now - a.was));

  if (heavier)
    changes.push({
      lead: `${heavier.row.key} takes more minutes per run.`,
      detail: `${heavier.now.toFixed(1)} min a run on ${heavier.row.repository}, up from ${heavier.was.toFixed(1)}.`,
      url: "/performance",
    });

  return changes.slice(0, MAX_CHANGES);
}
