// The Usage page's flow chart: each repo's jobs, by how the router placed them and the provider and
// runner size that ran them, in jobs, billed minutes and estimated cost.
//
// A job went through the router when a pick routed it (src/reports/routed-jobs.ts); that pick says whether it took the first step that fit, moved down the order
// (and why, as on the Router page's outcomes), or queued for a machine. Every other job that ran
// skipped the router: its labels named a runner directly. Picks are left out, as on the rest of the
// page.
//
// Cost is estimated as the provider pages do: the services at list price, GitHub's runners at its
// rates in private repos, self-hosted runners and machines free.
//
// Database cost: one statement over a range of job_timing_installation_idx, each job looking up its
// run attempt's picks by route_decision_pick_idx, grouped by what prices a job, the repo and the
// pick's outcome, then one read of the machines that ran them for their VM sizes. Reads
// job_timing's own rows, so the window keeps to RAW_RETENTION_DAYS.
import {
  type FlowLink,
  type FlowRoute,
  type RouterFlow,
  type RunFilters,
} from "@kinhin-relay/api-types";
import { providerOfEnvironment } from "@kinhin-relay/providers";
import { sql } from "drizzle-orm";
import { type Db, schema } from "../db/index.ts";
import { loadPriceBook } from "../providers/prices/prices.ts";
import { isCatalogProvider } from "../providers/catalog/provider-catalog.ts";
import { DAY_MS, RAW_RETENTION_DAYS } from "../time.ts";
import { environmentFor, MACHINE, nameMachines } from "./environments.ts";
import { BILLED_MINUTES, windowWhere } from "./job-sql.ts";
import { jobPerMinute, PUBLIC } from "./provider-report.ts";
import type { Environment } from "./job-times.ts";
import type { Window } from "./report-window.ts";
import { moveReason } from "./route-outcomes.ts";
import { cents, pricePeriods } from "./runner-rates.ts";
import { jobRoutingPick } from "./routed-jobs.ts";
import { jobFilterSql } from "./run-filters.ts";

const job = schema.jobTiming;
const decision = schema.routeDecision;
const repo = schema.githubRepository;

interface Row {
  period: number;
  labels: string;
  runner_group_name: string | null;
  machine_id: string | null;
  repository: string;
  public: number;
  /** The pick's skips as JSON, or null when the jobs skipped the router. */
  skipped: string | null;
  waited: number | null;
  jobs: number;
  billed: number;
}

/** How a pick placed its job, from its skips and whether it queued. */
export function flowRoute(skipped: string | null, waited: boolean): FlowRoute {
  if (skipped === null) return "direct";

  if (waited) return "waited";

  return moveReason(JSON.parse(skipped) as { reason: string }[]) ?? "first";
}

export async function routerFlow(
  db: Db,
  workspaceId: string,
  window: Window,
  filters: RunFilters = {},
  now = Date.now(),
): Promise<RouterFlow> {
  const to = window.to;
  const from = Math.max(window.from, to - RAW_RETENTION_DAYS * DAY_MS);
  const book = await loadPriceBook(db, now);
  const prices = pricePeriods(book, job.completedAt, from, to);

  const rows = await db.all<Row>(sql`
    with jobs as (
      select ${prices.period} as period, ${job.labels} as labels,
        ${job.runnerGroupName} as runner_group_name, ${job.machineId} as machine_id,
        ${job.repositoryFullName} as repository, ${PUBLIC} as public,
        ${BILLED_MINUTES} as billed, ${jobRoutingPick} as pick
      from ${job} left join ${repo} on ${repo.id} = ${job.repositoryId}
      where ${windowWhere(workspaceId, new Date(from), to)} and ${jobFilterSql(filters)}
    )
    select jobs.period, jobs.labels, jobs.runner_group_name, jobs.machine_id, jobs.repository,
      jobs.public, ${decision.skipped} as skipped, ${decision.waitedAt} is not null as waited,
      count(*) as jobs, sum(jobs.billed) as billed
    from jobs left join ${decision} on ${decision.id} = jobs.pick
    group by 1, 2, 3, 4, 5, 6, 7, 8`);

  // Label sets repeat across repos, periods and routes: read each once.
  const runners = new Map<string, { labels: string[]; env: Environment; provider: string }>();

  const runnerOf = (row: Row) => {
    const key = `${row.labels}\0${row.runner_group_name ?? ""}\0${row.machine_id ?? ""}`;
    let runner = runners.get(key);

    if (!runner) {
      const labels = JSON.parse(row.labels) as string[];
      const env = environmentFor(labels, row.runner_group_name, row.machine_id);
      runner = { labels, env, provider: providerOfEnvironment(env.key, isCatalogProvider) };
      runners.set(key, runner);
    }

    return runner;
  };

  for (const row of rows) runnerOf(row);
  // A machine's size is its VM's, from its row.
  const machines = new Map<string, Environment>();

  for (const { env } of runners.values())
    if (env.key.startsWith(MACHINE)) machines.set(env.key, env);
  await nameMachines(db, workspaceId, machines);

  const links = new Map<string, FlowLink>();
  let unpricedJobs = 0;

  for (const row of rows) {
    const { labels, env, provider } = runnerOf(row);
    const vcpus = env.size?.vcpus ?? null;
    const route = flowRoute(row.skipped, Boolean(Number(row.waited)));
    const jobs = Number(row.jobs);
    const minutes = Number(row.billed);

    const perMinute = jobPerMinute(
      book,
      provider,
      env,
      labels,
      row.runner_group_name,
      prices.at(Number(row.period)),
      Boolean(Number(row.public)),
    );

    if (perMinute === null) unpricedJobs += jobs;
    const key = `${row.repository}\0${route}\0${provider}\0${vcpus}`;

    const link = links.get(key) ?? {
      repository: row.repository,
      route,
      provider,
      vcpus,
      jobs: 0,
      minutes: 0,
      cost: 0,
    };

    link.jobs += jobs;
    link.minutes += minutes;
    link.cost += minutes * (perMinute ?? 0);
    links.set(key, link);
  }

  return {
    from,
    to,
    links: [...links.values()]
      .map((link) => ({ ...link, cost: cents(link.cost) }))
      .sort((a, b) => b.jobs - a.jobs),
    unpricedJobs,
  };
}
