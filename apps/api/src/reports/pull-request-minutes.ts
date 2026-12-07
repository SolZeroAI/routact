/**
 * CI minutes per pull request, for the Usage page's Pull requests view: every job that ran for a
 * pull request, across its pushes and re-runs, summed per pull request with its estimated cost.
 *
 * A job belongs to the pull request its workflow run names (workflow_run.pull_request_number, from
 * the run's pull_requests on GitHub). GitHub leaves that empty for a push to a branch before its
 * pull request opened, and for pull requests from forks, so a run without one is matched by its
 * repo and branch to a pull request another run on that branch named. The default branch is never
 * matched. What's left counts as outside pull requests, per repo.
 *
 * When each opened and merged comes from pull_request (src/ingest/pull-requests.ts), which has
 * rows only for pull requests with a delivery since it began; the first job's start stands in for
 * the rest.
 *
 * One repo's pull requests can be asked for, and a page of them in an order; the summary always
 * covers every pull request in the repo (or all repos).
 *
 * Reads job_timing's own rows, so the route keeps the window within RAW_RETENTION_DAYS.
 */
import {
  type AgentFilter,
  agentMatches,
  AGENTS,
  DEFAULT_PULL_REQUEST_SORT,
  PULL_REQUEST_PAGE,
  type PullRequestMinutes,
  type PullRequestReport,
  type PullRequestSize,
  pullRequestPage,
  type PullRequestSort,
  isAgentLogin,
  isPersonLogin,
  mergeAgents,
  runAgent,
  type RunAgent,
} from "@kinhin-relay/api-types";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { type Db, isMissingColumn, isMissingTable, schema } from "../db/index.ts";
import { loadPriceBook } from "../providers/prices/prices.ts";
import { BILLED_MINUTES, DURATION_MS, RAN_ON_RUNNER } from "./job-sql.ts";
import type { Window } from "./report-window.ts";
import { cached, LIVE_MS, roundDown } from "../report-cache.ts";
import { cents, pricePeriods, tenths } from "./runner-rates.ts";
import { minuteRate } from "./provider-report.ts";
import { PERSON } from "./run-filters.ts";

const job = schema.jobTiming;
const run = schema.workflowRun;

// Logins an agent pushes as, which aren't a pull request's author.
const AGENT_LOGINS = AGENTS.flatMap((agent) => agent.logins);

/**
 * Of a group's runs, who started the first one a person started (isPersonLogin, in SQL), as "<start ms, padded>|<login>"
 * so the earliest sorts first across groups too. Null when only bots and agents did.
 */
const FIRST_PERSON = sql<string | null>`min(case
  when ${PERSON} not like '%[bot]' and lower(${PERSON}) not in (${sql.join(
    AGENT_LOGINS.map((login) => sql`${login}`),
    sql`, `,
  )})
  then printf('%015d|', coalesce(${run.runStartedAt}, 0)) || ${PERSON} end)`;

/**
 * Which pull requests to list: one repo's (all when not given), from the coding agents `agent`
 * names, in an order, a page at a time.
 */
export interface PullRequestQuery {
  repository?: string;
  agent?: AgentFilter;
  sort?: PullRequestSort;
  offset?: number;
  limit?: number;
}

// A pull request's key, and a branch's, within a repo.
const prKey = (repository: string, number: number) => `${repository}#${number}`;
const branchKey = (repository: string, branch: string) => `${repository}\u0000${branch}`;

type Keyed = { repository: string; number: number | null; branch: string | null };

export async function pullRequestReport(
  db: Db,
  installationId: number,
  { from, to }: Window,
  {
    repository,
    agent,
    sort = DEFAULT_PULL_REQUEST_SORT,
    offset = 0,
    limit = PULL_REQUEST_PAGE,
  }: PullRequestQuery = {},
  now = Date.now(),
): Promise<PullRequestReport> {
  // Each page, and each new sort, reads the whole window again, so the list is kept for a little
  // while (src/report-cache.ts). Pages ask a moment apart, so windows within the same minute share it.
  const key = JSON.stringify([
    "pull-requests",
    installationId,
    roundDown(from, 60_000),
    roundDown(to, 60_000),
    repository,
  ]);

  const { all, outsideRows, repositories } = await cached(key, LIVE_MS, () =>
    pullRequestRows(db, installationId, { from, to }, repository, now),
  );

  if (!agent)
    return { ...pullRequestPage(all, outsideRows, { sort, offset, limit }), repositories };
  // The rest still count toward every job's minutes, as minutes outside the ones shown.
  const shown: PullRequestMinutes[] = [];
  const hidden = [...outsideRows];

  for (const pr of all)
    if (agentMatches(agent, pr.agent)) shown.push(pr);
    else hidden.push({ repository: pr.repository, minutes: pr.minutes });
  const page = pullRequestPage(shown, hidden, { sort, offset, limit });

  return { ...page, outside: outsideRows, repositories };
}

/** Every pull request's minutes in the window, and the repos that ran jobs in it. */
async function pullRequestRows(
  db: Db,
  installationId: number,
  { from, to }: Window,
  repository: string | undefined,
  now: number,
) {
  const book = await loadPriceBook(db, now);
  const prices = pricePeriods(book, job.completedAt, from, to);

  const inWindow = and(
    eq(job.installationId, installationId),
    gte(job.completedAt, new Date(from)),
    lt(job.completedAt, new Date(to)),
    RAN_ON_RUNNER,
  );

  const counted = repository ? and(inWindow, eq(job.repositoryFullName, repository)) : inWindow;
  const offDefault = sql`${run.headBranch} is not ${run.defaultBranch}`;

  // The branch a run without a pull request is matched by: none on the default branch.
  const unnamedBranch = sql<
    string | null
  >`case when ${run.pullRequestNumber} is null and ${offDefault} then ${run.headBranch} end`;

  // Sums per pull request or branch, grouped by what prices a job too.
  const sumsQuery = db
    .select({
      period: prices.period,
      repository: job.repositoryFullName,
      number: run.pullRequestNumber,
      branch: unnamedBranch,
      labels: job.labels,
      runnerGroupName: job.runnerGroupName,
      private: schema.githubRepository.private,
      runMs: sql<number>`sum(${DURATION_MS})`,
      rerunMs: sql<number>`sum(case when ${job.runAttempt} > 1 then ${DURATION_MS} else 0 end)`,
      billedMinutes: sql<number>`sum(${BILLED_MINUTES})`,
      firstAt: sql<number>`min(coalesce(${job.startedAt}, ${job.completedAt}))`,
    })
    .from(job)
    .leftJoin(run, and(eq(run.id, job.runId), eq(run.runAttempt, job.runAttempt)))
    .leftJoin(schema.githubRepository, eq(schema.githubRepository.id, job.repositoryId))
    .where(counted)
    .groupBy(
      ...prices.groupBy,
      job.repositoryFullName,
      run.pullRequestNumber,
      unnamedBranch,
      job.labels,
      job.runnerGroupName,
      schema.githubRepository.private,
    );

  // Per pull request and branch off the default one: its commits, which don't add up across the
  // sums' groups, and its newest run's title, which SQLite takes from the row holding
  // max(completed_at). Named rows also say which pull request each branch belongs to.
  const metaQuery = db
    .select({
      repository: job.repositoryFullName,
      number: run.pullRequestNumber,
      branch: run.headBranch,
      commits: sql<number>`count(distinct ${run.headSha})`,
      lastAt: sql<number>`max(${job.completedAt})`,
      title: run.displayTitle,
      firstPerson: FIRST_PERSON,
      agents: sql<string | null>`group_concat(distinct ${run.agent})`,
      defaultBranch: sql<string | null>`max(${run.defaultBranch})`,
    })
    .from(job)
    .innerJoin(run, and(eq(run.id, job.runId), eq(run.runAttempt, job.runAttempt)))
    .where(and(counted, offDefault))
    .groupBy(job.repositoryFullName, run.pullRequestNumber, run.headBranch);

  const prs = schema.pullRequest;

  const dateFields = {
    repository: prs.repositoryFullName,
    number: prs.number,
    openedAt: prs.openedAt,
    mergedAt: prs.mergedAt,
    closedAt: prs.closedAt,
  };

  const readDates = <Fields extends typeof dateFields>(fields: Fields) =>
    db
      .select(fields)
      .from(prs)
      // Only pull requests a run in the window named (the primary key answers each).
      .where(
        sql`(${prs.repositoryId}, ${prs.number}) in (
          select distinct ${job.repositoryId}, ${run.pullRequestNumber} from ${job}
          inner join ${run} on ${run.id} = ${job.runId} and ${run.runAttempt} = ${job.runAttempt}
          where ${counted} and ${run.pullRequestNumber} is not null)`,
      );

  const datesQuery = readDates({
    ...dateFields,
    authorLogin: prs.authorLogin,
    assigneeLogin: prs.assigneeLogin,
    baseRef: prs.baseRef,
    additions: prs.additions,
    deletions: prs.deletions,
    changedFiles: prs.changedFiles,
  })
    .catch((error) => {
      // Before the migration that adds who opened it and its size, the dates alone.
      if (isMissingColumn(error))
        return readDates(dateFields).then((rows) =>
          rows.map((row) => ({
            ...row,
            authorLogin: null,
            assigneeLogin: null,
            baseRef: null,
            additions: null,
            deletions: null,
            changedFiles: null,
          })),
        );
      throw error;
    })
    // Before its migration has run, every pull request goes without dates.
    .catch((error) => {
      if (isMissingTable(error)) return [];
      throw error;
    });

  // Every repo that ran jobs in the window, whichever one is asked for: the sums have them all
  // when none is.
  const repositoriesQuery = repository
    ? db.selectDistinct({ repository: job.repositoryFullName }).from(job).where(inWindow)
    : undefined;

  const [sums, metas, dates, otherRepositories] = await Promise.all([
    sumsQuery,
    metaQuery,
    datesQuery,
    repositoriesQuery,
  ]);

  const repositories = otherRepositories?.map((row) => row.repository) ?? [
    ...new Set(sums.map((row) => row.repository)),
  ];

  const datesOf = new Map(dates.map((row) => [prKey(row.repository, row.number), row]));

  // Each branch's pull request, the newest named run winning on a reused branch; and the title of
  // each pull request's newest named run.
  const branches = new Map<string, number>();
  const titles = new Map<string, string | null>();

  for (const meta of metas
    .filter((meta) => meta.number !== null)
    .toSorted((a, b) => Number(a.lastAt) - Number(b.lastAt))) {
    if (meta.branch !== null) branches.set(branchKey(meta.repository, meta.branch), meta.number!);
    titles.set(prKey(meta.repository, meta.number!), meta.title);
  }

  const numberOf = ({ repository, number, branch }: Keyed) =>
    number ?? (branch === null ? undefined : branches.get(branchKey(repository, branch)));

  const pullRequests = new Map<string, PullRequestMinutes>();
  const outside = new Map<string, number>();

  for (const row of sums) {
    const minutes = Number(row.runMs) / 60_000;
    const number = numberOf(row);

    if (number === undefined) {
      outside.set(row.repository, (outside.get(row.repository) ?? 0) + minutes);
      continue;
    }

    const key = prKey(row.repository, number);
    const dates = datesOf.get(key);

    const pr = pullRequests.get(key) ?? {
      repository: row.repository,
      number,
      title: titles.get(key) ?? null,
      minutes: 0,
      rerunMinutes: 0,
      cost: 0,
      commits: 0,
      openedAt: dates?.openedAt?.getTime() ?? null,
      mergedAt: dates?.mergedAt?.getTime() ?? null,
      closedAt: dates?.closedAt?.getTime() ?? null,
      firstRunAt: Number(row.firstAt),
      author: null,
      agent: null,
      size: sizeOf(dates),
      base: null,
    };

    pr.firstRunAt = Math.min(pr.firstRunAt, Number(row.firstAt));
    pr.minutes += minutes;
    pr.rerunMinutes += Number(row.rerunMs) / 60_000;
    pr.cost +=
      Number(row.billedMinutes) *
      minuteRate(book, row.labels, row.runnerGroupName, row.private, prices.at(Number(row.period)));
    pullRequests.set(key, pr);
  }

  // Each pull request's first person and its groups' agents, across its branches.
  const people = new Map<string, string>();
  const defaults = new Map<string, string>();
  const agents = new Map<string, (RunAgent | null)[]>();

  for (const meta of metas) {
    const number = numberOf(meta);

    if (number === undefined) continue;
    const key = prKey(meta.repository, number);
    const pr = pullRequests.get(key);

    if (!pr) continue;
    pr.commits += Number(meta.commits);
    const first = people.get(key);

    if (meta.firstPerson && (!first || meta.firstPerson < first)) people.set(key, meta.firstPerson);
    agents.set(key, [...(agents.get(key) ?? []), runAgent(meta.agents, meta.branch)]);

    if (meta.defaultBranch) defaults.set(key, meta.defaultBranch);
  }

  const all = [...pullRequests].map(([key, pr]) => ({
    ...pr,
    author: authorOf(datesOf.get(key)) ?? people.get(key)?.split("|")[1] ?? null,
    agent: mergeAgents(agents.get(key) ?? []),
    base: baseOf(datesOf.get(key)?.baseRef, defaults.get(key)),
    minutes: tenths(pr.minutes),
    rerunMinutes: tenths(pr.rerunMinutes),
    cost: cents(pr.cost),
  }));

  const outsideRows = [...outside].map(([repository, minutes]) => ({
    repository,
    minutes: tenths(minutes),
  }));

  return { all, outsideRows, repositories: repositories.sort() };
}

/**
 * Who opened a pull request, as its row says: the person, or the person it was assigned to when an
 * agent's account opened it. Undefined when its row names no person.
 */
function authorOf(row: { authorLogin: string | null; assigneeLogin: string | null } | undefined) {
  if (isPersonLogin(row?.authorLogin)) return row.authorLogin;

  if (row?.authorLogin && isAgentLogin(row.authorLogin) && isPersonLogin(row.assigneeLogin))
    return row.assigneeLogin;

  return undefined;
}

/** A pull request's size from its row, when GitHub has said all of it. */
function sizeOf(
  row:
    | { additions: number | null; deletions: number | null; changedFiles: number | null }
    | undefined,
): PullRequestSize | null {
  if (row?.additions == null || row.deletions == null || row.changedFiles == null) return null;

  return { additions: row.additions, deletions: row.deletions, files: row.changedFiles };
}

/** The branch it merges into, unless that's the repo's default branch (or either isn't known). */
const baseOf = (baseRef: string | null | undefined, defaultBranch: string | undefined) =>
  baseRef && defaultBranch && baseRef !== defaultBranch ? baseRef : null;
