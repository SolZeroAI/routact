import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import type { Env } from "../env.ts";
import { createDb, type Db } from "../db/index.ts";
import { syncAppInstallations } from "../github/enterprise.ts";
import { syncSpendInstallations } from "../github/spend-app.ts";
import { checkDeadLetterGrowth } from "../ingest/dead-letter-alert.ts";
import { purgeOldJobTimings } from "../ingest/job-timings.ts";
import { purgeExpiredAiAnswers, purgeOldActivity } from "../ingest/retention.ts";
import { releasesToken, syncRunnerReleases } from "../machines/runner-releases.ts";
import { runCronTasks, sendHealthAlerts } from "../operator/health-issues.ts";
import { checkIntegrations } from "../operator/integration-issues.ts";
import { sendOperatorDigests } from "../operator/operator-digest.ts";
import { sendOperatorPings } from "../operator/operator-pings.ts";
import { sendProductEvents } from "../operator/product-events.ts";
import { loadCatalog } from "../providers/catalog/provider-catalog.ts";
import {
  purgeOldProviderUsage,
  syncProviderConnections,
} from "../providers/connections/provider-sync.ts";
import { pollActionsUsage } from "../providers/minutes/actions-billing.ts";
import { checkPrices } from "../providers/prices/price-check.ts";
import { purgeOldWorkflowRuns } from "../reports/runs.ts";
import { enqueueSignalRollups } from "../reports/signals.ts";
import { enqueueWeeklyDigests } from "../reports/weekly-digest.ts";
import { sweepUnroutable } from "../alerts/routing-issues.ts";
import { sweepRunners } from "../alerts/runner-issues.ts";
import { alertWorkspaces } from "../alerts/workspace-alerts.ts";
import { sweepPicks } from "../routing/pick-sweep.ts";
import { sweepProviderHealth } from "../routing/provider-health.ts";
import { WorkerEnv } from "./worker-env.ts";

// Match the second, third and fourth entries of the Worker's cron triggers; the first is hourly.
const USAGE_CRON = "*/15 * * * *";
const PRICE_CRON = "30 6 * * *";
const DIGEST_CRON = "0 13 * * *";

type Run = { readonly env: Env; readonly db: Db; readonly at: Date };

/** A cron trigger's tasks by name, as runCronTasks records each one's outcome. */
type CronTasks = Parameters<typeof runCronTasks>[1];

// The 15-minute cron's workspace checks, then the health alerts that are due. The checks finish
// first, so a runner that came back online stays quiet.
function healthAlertTasks({ env, db, at }: Run) {
  const checks = {
    sweepRunners: sweepRunners(env, db, at),
    sweepUnroutable: sweepUnroutable(db, at),
  };

  return {
    ...checks,
    sendHealthAlerts: Promise.allSettled(Object.values(checks))
      .then(() => sendHealthAlerts(env, at))
      .then((alerts) => alertWorkspaces(env, db, alerts)),
  };
}

// Every 15 minutes: Actions usage from GitHub billing, stuck pick runners and lost routed jobs
// (src/routing/pick-sweep.ts), hosted runner types that stopped picking up jobs
// (src/routing/provider-health.ts), the window's operator pings and product events, then the
// workspace and health alerts.
function usageTasks(run: Run): CronTasks {
  const { env, at } = run;

  return {
    ...healthAlertTasks(run),
    pollActionsUsage: pollActionsUsage(env, at),
    sweepPicks: sweepPicks(env),
    sendOperatorPings: sendOperatorPings(env, at),
    sendProductEvents: sendProductEvents(env, at),
    sweepProviderHealth: sweepProviderHealth(env, at.getTime()),
  };
}

// Daily: providers' price pages (src/providers/prices/price-check.ts).
function priceTasks({ env, at }: Run): CronTasks {
  return { checkPrices: checkPrices(env, at) };
}

// Daily: the operator digests, and on Mondays each workspace's weekly CI digest email.
function digestTasks({ env, at }: Run): CronTasks {
  return {
    sendOperatorDigests: sendOperatorDigests(env, at),
    enqueueWeeklyDigests: enqueueWeeklyDigests(env, at),
  };
}

// Hourly: dead-letter growth, retention (job timings, workflow runs, Activity, provider usage,
// cached AI answers), Spend App and enterprise installs, provider account syncs, signal rollups,
// integration checks and new actions/runner releases.
function hourlyTasks({ env, db, at }: Run): CronTasks {
  const archive = { jobs: env.CI_JOBS_ARCHIVE, runs: env.CI_RUNS_ARCHIVE };

  return {
    checkDeadLetterGrowth: checkDeadLetterGrowth(env),
    purgeOldJobTimings: purgeOldJobTimings(db, at.getTime(), archive),
    purgeOldWorkflowRuns: purgeOldWorkflowRuns(db, at.getTime(), archive),
    purgeOldActivity: purgeOldActivity(db),
    syncSpendInstallations: syncSpendInstallations(env, at),
    syncAppInstallations: syncAppInstallations(env, db, at),
    syncProviderConnections: syncProviderConnections(env),
    purgeOldProviderUsage: purgeOldProviderUsage(db, at),
    purgeExpiredAiAnswers: purgeExpiredAiAnswers(db, at.getTime()),
    enqueueSignalRollups: enqueueSignalRollups(env),
    checkIntegrations: checkIntegrations(env, db, at),
    syncRunnerReleases: releasesToken(env, db).then((token) => syncRunnerReleases(db, token)),
  };
}

const tasksFor = (cron: string) =>
  Match.value(cron).pipe(
    Match.when(USAGE_CRON, () => usageTasks),
    Match.when(PRICE_CRON, () => priceTasks),
    Match.when(DIGEST_CRON, () => digestTasks),
    Match.orElse(() => hourlyTasks),
  );

/**
 * Runs one cron trigger's tasks. Each runs even if another throws; a failure still fails the
 * invocation, and one that keeps failing reaches operators (src/operator/health-issues.ts).
 */
export const runSchedule = Effect.fn("cron.run")(function* (controller: ScheduledController) {
  const env = yield* WorkerEnv;
  const db = createDb(env.DB);
  const at = new Date(controller.scheduledTime);

  yield* Effect.annotateCurrentSpan({ cron: controller.cron });

  yield* Effect.promise(() => loadCatalog(db));

  const tasks = tasksFor(controller.cron)({ env, db, at });

  yield* Effect.promise(() => runCronTasks(db, tasks));
});

/** The Worker's scheduled handler: runs runSchedule with this invocation's bindings. */
export function handleScheduled(controller: ScheduledController, env: Env) {
  return Effect.runPromise(runSchedule(controller).pipe(Effect.provideService(WorkerEnv, env)));
}
