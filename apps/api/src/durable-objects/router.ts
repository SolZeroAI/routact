import type { ShapePlatform } from "@kinhin-relay/providers";
import {
  type MachineRunners,
  machineRunnersOf,
  orderMachineRunners,
  preferFirst,
  type RelayInputs,
  type RunnerKey,
} from "@kinhin-relay/runner-order";
import { Recent } from "../recent.ts";
import { accountUsage } from "../providers/minutes/actions-billing.ts";
import { accountSpend } from "../providers/prices/provider-spend.ts";
import { resolveRunnerOrder } from "../routing/runner-orders.ts";
import {
  blacksmithMinutes,
  type BlacksmithMinutes,
} from "../providers/minutes/blacksmith-minutes.ts";
import { checklaneMinutes, type ChecklaneMinutes } from "../providers/minutes/checklane-minutes.ts";
import { readBoatStarts, StartBudget } from "../providers/connections/boat-limits.ts";
import {
  ACCOUNT_TTL_MS,
  groundboxHeld,
  groundboxMinutes,
  type GroundboxReading,
  readGroundboxAccount,
} from "../providers/connections/groundbox-account.ts";
import { DurableObject } from "cloudflare:workers";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import type { QueueEntry } from "@kinhin-relay/machine-protocol";
import { GitHubRateLimitError } from "../github/github-api.ts";
import {
  appInstallationToken,
  installationTokenWithExpiry,
  orgAppSlugs,
} from "../github/github-app.ts";
import type { SharedTokenAnswer } from "../github/workspace-token.ts";
import { userCanReadRepo } from "../github/repos-api.ts";
import { listRunners, type GitHubRunner, type RunnerScope } from "../github/runners-api.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { inWorkspace } from "../machines/machines.ts";
import { runStartersForJobs } from "../ingest/job-starters.ts";
import { clearJobMachine, setJobMachine } from "../ingest/jobs.ts";
import { findRepo } from "../github/repositories.ts";
import { jobName } from "../reports/run-job.ts";
import {
  cleared,
  healthGate,
  healthId,
  updateHealth,
  type JobSignal,
  type LabelHealth,
} from "../routing/provider-health.ts";
import { earlierPick, jobKey } from "../routing/route-decisions.ts";
import {
  afterJob,
  machineGate,
  unhealthyOf,
  type MachineHealth,
  type MachineOutcome,
  type MachineUnhealthy,
} from "../routing/machine-health.ts";
import { recordOutcomes } from "../operator/health-issues.ts";
import { machineIssue } from "../operator/machine-issues.ts";

/** A machine the Router skips, as the Runners page shows it beside the machine's own name. */
export type UnhealthyMachine = Omit<MachineUnhealthy, "machine">;

import type { RetryPick } from "../routing/retries.ts";
import {
  MAX_REQUEUES,
  NO_MACHINE_GIVE_UP_MS,
  type StrandedReason,
  strandedJobName,
} from "../routing/stranded-jobs.ts";
import { log as baseLog, logDispatch, withLogContext } from "../log.ts";
import { traced } from "../tracing.ts";
import { providersOfAppSlugs, type HostedProviderId } from "@kinhin-relay/providers";
import { type ProviderAccess, unhealthyCauseText } from "@kinhin-relay/activity";
import {
  APP_CHECKED,
  APPS_TTL_MS,
  missed,
  missGate,
  SEEN_TTL_MS,
  seenId,
  missId,
  type RepoMiss,
} from "../routing/provider-takeover.ts";
import {
  fetchGroupAccess,
  matchLabels,
  parseStoredLabels,
  runnerStatus,
  runnerListKey,
  scopeKey,
  type GroupAccess,
} from "../github/github-runners.ts";
import {
  admits,
  canClaim,
  chooseAndHold,
  chooseMachine,
  decideRoute,
  fits as fitsLabels,
  fullMachines,
  readyMachines,
  retryOrder,
  heldSlots,
  isolatedLabels,
  machineCpus,
  machineLabels,
  machineWant,
  mayReroute,
  runsIsolated,
  lastPicked,
  needsOwnerAccess,
  newRouteId,
  routeIdFromLabels,
  routeLabel,
  topSkip,
  unavailableMachines,
  waitingDecision,
  waitingLine,
  waitsForMachine,
  ROUTE_TTL_MS,
  type Candidate,
  type HeldSlots,
  type JobStarters,
  type MachinePick,
  type QueuedJob,
  type Rerun,
  type Route,
  type RouteDecision,
  type Waiting,
} from "../routing/routing.ts";

// The relay's inputs (RelayInputs): labels a machine must all have (`machine`), the GitHub-hosted
// label (`github`), and each hosted provider's label. Empty: don't use that provider.
export interface PickedJob extends JobStarters, RelayInputs {
  workspaceId: string;
  installationId: number;
  repositoryId: number;
  repo: string;
  runId: number;
  // Public repos never go to a machine: anyone could run code on it with a pull request.
  private: boolean;
  // startedBy, triggeredBy and runAttempt (JobStarters): who started the run and this attempt, and
  // which attempt it is. A machine that's `only_me` takes the job when its owner started the run:
  // on the first attempt, only when its owner started that attempt too (admits).
  // Set when this attempt is an automatic retry (src/routing/retries.ts): where the job failed and where
  // the retry should go.
  retry?: RetryPick | null;
  // An auto relay's size in vCPUs and the provider the Router page put first for the job
  // (src/routing/auto-jobs.ts).
  size?: number;
  first?: RunnerKey | null;
  // A shaped relay's platform and `cpus` input (RouteRequest).
  platform?: ShapePlatform;
  cpus?: number;
  // Only this kind of machine may take the job: set on a job that waits for (or is re-run on) a
  // Self-hosted step narrowed to personal or shared runners, so it keeps to that step's machines.
  machineRunners?: MachineRunners;
}

const ROUTE_KEY = "route:";

// Jobs waiting for a machine slot (Router.wait), by the route id their pick answered.
const WAIT_KEY = "wait:";

// Which waiting jobs each machine was last told wait on it (tellWaiting): the jobs, or a count
// from before the Router said which.
const WAITING_TOLD_KEY = "waiting-told";

interface WaitingTold {
  workspaceId: string;
  machines: Record<string, QueueEntry[] | number>;
}

// How often the Router looks for a free slot while jobs wait. A machine finishing a job also
// wakes it (release).
const WAIT_POLL_MS = 10_000;

interface WaitingJob extends Waiting {
  job: PickedJob;
  // How many times the job went back in line after a machine didn't start it (requeueSent).
  requeues?: number;
  // The machine it was last sent to, tried last.
  avoid?: string;
  // Since when no machine that could take it has been online (drain).
  noMachineSince?: number;
  // The job's name and workflow once its `queued` webhook said which job it is, for the queue its
  // machines show (tellWaiting).
  name?: string;
  workflow?: string;
}

// A route as the Router keeps it. A route to a connected machine keeps the job its pick was for,
// so the job can go back in line if it never starts on the machine (requeue, requeueSent).
interface StoredRoute extends Route {
  job?: PickedJob;
  requeues?: number;
}

// Each hosted provider runner type's health (src/routing/provider-health.ts), by healthId.
const HEALTH_KEY = "health:";

// Each hosted provider that missed a job of a repo (src/routing/provider-takeover.ts), by missId.
const MISS_KEY = "miss:";
const SEEN_KEY = "seen:";

// Each machine whose jobs keep failing in setup (src/routing/machine-health.ts), by machine id.
const MACHINE_HEALTH_KEY = "machine-health:";

// How long a GitHub org's runner group access is reused before it's read again. Groups change
// rarely and take a few calls to read.
const GROUP_ACCESS_TTL_MS = 5 * 60_000;

// How long a machine owner's read access to a repo is reused before GitHub is asked again.
const OWNER_ACCESS_TTL_MS = 10 * 60_000;

// How long a pick reuses an account's provider spend for spend limits.
const SPEND_TTL_MS = 60_000;

// How long the dashboard reuses an org's (or repo's) runner list (status, busy, labels).
const RUNNER_LIST_TTL_MS = 30_000;

// How old a runner list a pick accepts, so a push that starts many runs at once asks GitHub once
// rather than once per run. Short, since a runner's busy status decides whether it gets the job.
const PICK_RUNNER_LIST_TTL_MS = 5_000;

// How long the scan of an account's private repos for runners to add is reused. The Runners page
// and the Add runners dialog share it; the dialog's Rescan reads it fresh.
const FOUND_LIST_TTL_MS = 10 * 60_000;

/** A runner list as GitHub answered it, and when (epoch ms). */
export type RunnerList = { runners: GitHubRunner[]; checkedAt: number };

// One per workspace, addressed by workspace id. Decides where each picked job's run goes and
// keeps the routes it hands out (src/routing/routing.ts), so the job queued on a route's label can find
// its machine.
export class Router extends DurableObject<Env> {
  // Every line says which workspace's Router wrote it: the object is named by the workspace id.
  private get log() {
    return baseLog.with({ workspaceId: this.ctx.id?.name });
  }

  // What GitHub said, kept in memory while the object is awake: runner group access by
  // installation id, each org's or repo's runner list by `<installation>:<scope key>`, and whether
  // a machine owner can read a repo by `<installation>:<repo id>:<owner GitHub id>`. Also each
  // account's provider spend this month by `<installation>:<provider>`, so a burst of jobs doesn't
  // read D1 for every pick.
  private groupAccess = new Recent<number, Map<number, GroupAccess>>();
  private runnerLists = new Recent<string, RunnerList>();
  private ownerAccess = new Recent<string, boolean>();
  private skipSetting = new Recent<string, boolean>();
  private spend = new Recent<string, { account: string; spentUsd: number }>();
  private freeMinutes = new Recent<string, BlacksmithMinutes>();
  private checklaneMinutes = new Recent<number, ChecklaneMinutes>();
  // Boat's job starts left, from the workspace's Boat connection (src/providers/connections/boat-limits.ts).
  private boatStarts = new StartBudget();
  // Groundbox's account (free minutes, holds), from the workspace's connection.
  private groundbox = new Recent<string, GroundboxReading>(1_000);
  // The hosted providers whose GitHub App is installed on an org, by installation id; null when
  // GitHub couldn't say.
  private providerApps = new Recent<number, HostedProviderId[] | null>(1_000);

  /**
   * The installation's GitHub token, shared by every pick, takeover and machine job of the
   * workspace (src/github/workspace-token.ts). Held in this object's memory, never in storage,
   * and reused until 5 minutes before it expires. A refusal for the App's token limit comes back as
   * an answer, since an error's class doesn't survive the call.
   */
  async installationToken(installationId: number): Promise<SharedTokenAnswer> {
    try {
      const { token, expiresAt } = await installationTokenWithExpiry(this.env, installationId);

      return { token, expiresAt };
    } catch (error) {
      if (!(error instanceof GitHubRateLimitError)) throw error;

      return {
        rateLimited: true,
        retryAfter: error.retryAfter,
        message: error.message,
      };
    }
  }

  /**
   * An org's (or repo's) self-hosted runners for the dashboard's Runners and Router pages, reused
   * for RUNNER_LIST_TTL_MS so the pages' refreshes don't each ask GitHub, with when GitHub was
   * asked (epoch ms). Null when GitHub can't be asked.
   */
  async githubRunners(
    installationId: number,
    scope: RunnerScope,
    maxAge = RUNNER_LIST_TTL_MS,
  ): Promise<RunnerList | null> {
    try {
      return await this.checkedRunnerList(maxAge, installationId, scope);
    } catch (error) {
      this.log.warn("github.runners_unavailable", "github runners unavailable", {
        installationId,
        scope: scopeKey(scope),
        error,
      });

      return null;
    }
  }

  /**
   * The runner lists of several scopes, such as each of an account's private repos, for finding
   * runners to add. Reused for FOUND_LIST_TTL_MS unless `fresh`. Null for a list GitHub refused.
   */
  githubRunnerLists(installationId: number, scopes: RunnerScope[], { fresh = false } = {}) {
    const maxAge = fresh ? 0 : FOUND_LIST_TTL_MS;

    return Promise.all(
      scopes.map(async (scope) => {
        const list = await this.githubRunners(installationId, scope, maxAge);

        return list?.runners ?? null;
      }),
    );
  }

  // An org's or repo's runner list, no older than `maxAge`. The dashboard and picks share one copy.
  private checkedRunnerList(
    maxAge: number,
    installationId: number,
    scope: RunnerScope,
  ): Promise<RunnerList> {
    return this.runnerLists.get(runnerListKey(installationId, scope), maxAge, async () => ({
      runners: await listRunners(await appInstallationToken(this.env, installationId), scope),
      checkedAt: Date.now(),
    }));
  }

  private async runnerList(maxAge: number, installationId: number, scope: RunnerScope) {
    return (await this.checkedRunnerList(maxAge, installationId, scope)).runners;
  }

  /**
   * Whether a machine's owner can read the job's repo, as the job's installation sees it. Reused
   * for OWNER_ACCESS_TTL_MS. No owner, or GitHub can't be asked: no, and the machine sits this job
   * out (nothing is cached, so the next pick asks again). `rate_limited` when GitHub refused for
   * the installation's API limit, so the pick can say why.
   */
  private async ownerCanRead(
    machineId: string,
    ownerGithubId: number | null,
    job: PickedJob,
  ): Promise<boolean | "rate_limited"> {
    let allowed = false;

    if (ownerGithubId !== null) {
      const key = `${job.installationId}:${job.repositoryId}:${ownerGithubId}`;

      try {
        allowed = await this.ownerAccess.get(key, OWNER_ACCESS_TTL_MS, async () =>
          userCanReadRepo(
            await appInstallationToken(this.env, job.installationId),
            job.repo,
            ownerGithubId,
          ),
        );
      } catch (error) {
        this.log.warn("router.owner_access_unknown", "machine owner's repo access unknown", {
          machineId,
          repo: job.repo,
          rateLimited: error instanceof GitHubRateLimitError,
          error,
        });

        if (error instanceof GitHubRateLimitError) return "rate_limited";
      }
    }

    if (!allowed)
      this.log.info("router.machine_skipped", "machine skipped: owner can't read repo", {
        machineId,
        repo: job.repo,
      });

    return allowed;
  }

  /**
   * Where the run's next job goes, walking the repository's runner order (src/routing/runner-orders.ts): a machine route's
   * `rr-<id>`, the job's own `github` label, or no runner and the reason. A GitHub step with a
   * minutes limit passes the job on once the job's account nears its included quota.
   */
  async route(job: PickedJob): Promise<RouteDecision> {
    const ids = {
      workspaceId: job.workspaceId,
      installationId: job.installationId,
      repo: job.repo,
      runId: job.runId,
    };

    return withLogContext(ids, () =>
      traced(
        "router.route",
        {
          "kinhin-relay.workspace_id": job.workspaceId,
          "github.installation_id": job.installationId,
          "github.repository": job.repo,
          "github.run_id": job.runId,
          "kinhin-relay.retry": Boolean(job.retry),
        },
        async (span) => {
          const startedAt = Date.now();
          const decision = await this.decide(job);
          logDecision(job, decision, Date.now() - startedAt);
          span.setAttributes({
            "kinhin-relay.skipped": decision.skipped.length,
            "kinhin-relay.own_order": Boolean(decision.ownOrder),
            ...(decision.runner === null
              ? { "kinhin-relay.reason": decision.reason }
              : {
                  "kinhin-relay.runner": decision.runner,
                  "kinhin-relay.step": decision.step,
                  "kinhin-relay.waited": Boolean(decision.waited),
                }),
          });

          return decision;
        },
      ),
    );
  }

  private async decide(job: PickedJob): Promise<RouteDecision> {
    const db = createDb(this.env.DB);

    // One Groundbox reading per workspace a minute; a failed read is tried again next job.
    const groundboxAccount = () =>
      this.groundbox.get(
        job.workspaceId,
        ACCOUNT_TTL_MS,
        () => readGroundboxAccount(this.env, db, job.workspaceId),
        (reading) => reading.ok || reading.reason !== "read_failed",
      );

    // The full machines the Self-hosted steps found, if the walk got that far, to tell them when a
    // later step takes the job.
    const spilled: string[] = [];

    const [[workspace], { order, scope }] = await Promise.all([
      db
        .select({
          skipUnhealthy: schema.workspace.skipUnhealthyRunners,
          accountType: schema.githubInstallation.accountType,
          accountLogin: schema.githubInstallation.accountLogin,
        })
        .from(schema.workspace)
        .leftJoin(
          schema.githubInstallation,
          eq(schema.githubInstallation.id, schema.workspace.installationId),
        )
        .where(eq(schema.workspace.id, job.workspaceId))
        .limit(1),
      resolveRunnerOrder(db, job.workspaceId, job.repositoryId),
      // Jobs already waiting get a free slot before this one can.
      this.drain(),
    ]);

    const walked = await decideRoute(
      retryOrder(preferFirst(order, job.first), job.retry),
      // Some hosted providers only serve organizations (SKIPS_PERSONAL_ACCOUNTS).
      { ...job, personal: workspace?.accountType === "User" },
      // Off: machines that keep failing jobs in setup still take them.
      async (ignoreHealth, runners) => {
        const pick = await this.pickMachine(job, {
          ignoreHealth: ignoreHealth || workspace?.skipUnhealthy === false,
          runners,
        });

        if (pick && typeof pick === "object" && "full" in pick && pick.machineIds)
          spilled.push(...pick.machineIds);

        return pick;
      },
      // The job's own account: each GitHub account has its own quota, never pooled (#117).
      () => accountUsage(db, job.installationId),
      // Off: every hosted step takes its jobs, however they've been going.
      workspace?.skipUnhealthy === false
        ? undefined
        : (key, label) => this.checkHealth(healthId(key, label)),
      // Also per account: a provider bills each GitHub org on its own.
      // Spend only grows as jobs finish, and a limit is a soft cap, so a minute-old read will do.
      (key) =>
        this.spend.get(`${job.installationId}:${key}`, SPEND_TTL_MS, () =>
          accountSpend(db, job.installationId, key),
        ),
      // Blacksmith's count only changes when the hourly sync lands; Groundbox's is read live.
      // Checklane's is the job's own account's, from its spend, which a minute-old read covers.
      async (key) =>
        key === "groundbox"
          ? groundboxMinutes(await groundboxAccount())
          : key === "checklane"
            ? this.checklaneMinutes.get(job.installationId, SPEND_TTL_MS, () =>
                checklaneMinutes(db, job.installationId),
              )
            : this.freeMinutes.get(job.workspaceId, SPEND_TTL_MS, () =>
                blacksmithMinutes(db, job.workspaceId),
              ),
      // Only Boat's plans cap job starts, and only its connection can say how many are left.
      async (key) =>
        key === "boat"
          ? this.boatStarts.check(() => readBoatStarts(this.env, db, job.workspaceId))
          : null,
      // Only Groundbox's connection says when it would hold a job.
      async (key) => (key === "groundbox" ? groundboxHeld(await groundboxAccount()) : null),
      (key) =>
        this.checkAccess(key, job, workspace?.accountType ?? null, workspace?.accountLogin ?? null),
    );

    const decision: RouteDecision = scope === "repository" ? { ...walked, ownOrder: true } : walked;

    if (decision.runner !== null && decision.step === "boat") this.boatStarts.took();

    if (waitsForMachine(decision)) return this.wait(job, decision);

    if (decision.runner !== null && spilled.length > 0) await this.tellSpilled(spilled);

    return decision;
  }

  // Tells each full machine a job that fit it went elsewhere, so its app can say so.
  private async tellSpilled(machineIds: string[]) {
    const at = Date.now();
    await Promise.all(
      machineIds.map(async (id) => {
        try {
          await this.env.MACHINE_LINK.getByName(id).spilled(at);
        } catch (error) {
          this.log.warn("router.spillover_not_sent", "spillover not sent to machine", {
            machineId: id,
            error,
          });
        }
      }),
    );
  }

  // Every machine that fits is full and nothing else in the order takes the job: it waits in line
  // for a slot instead of failing. The pick answers the route's label now, so the job sits queued
  // on GitHub (up to its 24 hours) like any job waiting for a self-hosted runner; drain makes the
  // route once a machine has room.
  private async wait(
    job: PickedJob,
    decision: Extract<RouteDecision, { runner: null }>,
  ): Promise<RouteDecision> {
    // It waits for the machines of the step that found them full.
    const runners = decision.skipped.find((step) => step.reason === "machine_full")?.runners;

    const waiting: WaitingJob = {
      id: newRouteId(),
      queuedAt: Date.now(),
      repositoryId: job.repositoryId,
      runId: job.runId,
      job: runners ? { ...job, machineRunners: runners } : job,
    };

    await this.ctx.storage.put(WAIT_KEY + waiting.id, waiting);
    await this.wakeIn(WAIT_POLL_MS);

    // Its routing.decision line (result "waiting") says why, and which route it waits on.
    return waitingDecision(decision, routeLabel(waiting.id));
  }

  /**
   * Gives free machine slots to waiting jobs, longest waiting first. A job a machine takes gets its
   * route under the id its pick answered, and once its `queued` webhook has come, goes to the
   * machine. Jobs that want the same machines as one that found none free wait their turn behind it.
   */
  async drain(): Promise<void> {
    const now = Date.now();
    const stored = await this.ctx.storage.list<WaitingJob>({ prefix: WAIT_KEY });

    if (stored.size === 0) return this.tellWaiting(new Map());
    const line = waitingLine([...stored.values()], now);

    if (line.length < stored.size) {
      const live = new Set(line.map((entry) => WAIT_KEY + entry.id));
      const expired = [...stored.keys()].filter((key) => !live.has(key));

      // delete() takes at most 128 keys at a time.
      for (let i = 0; i < expired.length; i += 128)
        await this.ctx.storage.delete(expired.slice(i, i + 128));
    }

    // Per set of machines a job wants that took none: true when none of them is online (the job
    // ends after a while), false when they're only busy (it waits).
    const stuck = new Map<string, boolean>();
    // Per set of wanted machines that are all busy, their ids, and how many jobs wait on each.
    const busy = new Map<string, string[]>();
    const waitingOn = new Map<string, QueueEntry[]>();
    let left = 0;

    for (const entry of line) {
      const wants = wantsKey(entry.job);
      let none = stuck.get(wants);

      if (none === undefined) {
        const pick = await this.pickMachine(entry.job, {
          waiting: entry,
          ignoreHealth: !(await this.skipsUnhealthy(entry.job.workspaceId)),
        });

        if (typeof pick === "string") {
          if (!(await this.handOff(entry))) left++;
          continue;
        }

        none = !(pick && ("full" in pick || "rateLimited" in pick));
        stuck.set(wants, none);

        if (pick && "full" in pick) busy.set(wants, pick.machineIds ?? []);
      }

      if (await this.noMachine(entry, none, now)) continue;
      left++;

      const queued: QueueEntry = {
        repo: entry.job.repo,
        since: entry.queuedAt,
        ...(entry.name ? { name: entry.name } : {}),
        ...(entry.workflow ? { workflow: entry.workflow } : {}),
      };

      for (const id of busy.get(wants) ?? [])
        waitingOn.set(id, [...(waitingOn.get(id) ?? []), queued]);
    }

    await this.tellWaiting(waitingOn, line[0]?.job.workspaceId);

    if (left > 0) await this.wakeIn(WAIT_POLL_MS);
  }

  // Sends a waiting job its machine took to that machine, once its `queued` webhook has said which
  // job it is (before that, the route waits for claim like any other). False when sending failed
  // or the machine went offline: the job goes back in line, in its old place.
  private async handOff(entry: WaitingJob): Promise<boolean> {
    const route = await this.ctx.storage.get<StoredRoute>(ROUTE_KEY + entry.id);

    if (route?.jobId === undefined) return true;

    const dispatch = {
      source: "waiting_line" as const,
      routeId: route.id,
      machineId: route.machineId,
      workspaceId: entry.job.workspaceId,
      jobId: route.jobId,
    };

    const startedAt = Date.now();

    try {
      await setJobMachine(createDb(this.env.DB), route.jobId, route.machineId);

      const result = await this.env.MACHINE_LINK.getByName(route.machineId).run({
        route,
        workspaceId: entry.job.workspaceId,
      });

      logDispatch({
        ...dispatch,
        result,
        sendMs: Date.now() - startedAt,
        waitMs: Date.now() - entry.queuedAt,
      });

      if (result !== "offline") return true;
    } catch (error) {
      logDispatch({ ...dispatch, result: "error", error, waitMs: Date.now() - entry.queuedAt });
    }

    await this.backInLine(route, entry);

    return false;
  }

  /**
   * Puts a claimed job back in line when its machine went offline before the job reached it
   * (MachineLink.run said "offline"), so it doesn't sit queued on a label nobody serves (#71). The
   * next machine with room takes it, or the same one once it reconnects; until then it waits like
   * a job for a full machine. The job keeps its place in line and its label.
   */
  async requeue(routeId: string): Promise<void> {
    const queued = await this.ctx.blockConcurrencyWhile(async () => {
      const route = await this.ctx.storage.get<StoredRoute>(ROUTE_KEY + routeId);

      if (!route?.job || route.jobId === undefined || route.state === "done") return false;
      await this.backInLine(route, waitingFrom(route, route.job));

      return true;
    });

    if (!queued) return;
    this.log.info("router.requeued", "job back in line: machine went offline", {
      routeId,
      reason: "machine_offline",
    });
    await this.drain();
  }

  /**
   * Puts a job back in line when it was sent to a machine but never started there: the machine
   * reported its runner failed, or went offline and its runner isn't connected to GitHub
   * (MachineLink). The machine's runner is already removed, so the next machine with room mints
   * another on the same label. The machine it was sent to goes last. After MAX_REQUEUES the job
   * ends instead (StrandedJob).
   */
  async requeueSent(routeId: string, jobId: number, machineId: string): Promise<void> {
    const moved = await this.ctx.blockConcurrencyWhile(async () => {
      const route = await this.ctx.storage.get<StoredRoute>(ROUTE_KEY + routeId);

      if (!route?.job || route.jobId !== jobId || route.machineId !== machineId) return null;
      const requeues = (route.requeues ?? 0) + 1;
      const entry: WaitingJob = { ...waitingFrom(route, route.job), requeues, avoid: machineId };

      if (requeues > MAX_REQUEUES) await this.ctx.storage.delete(ROUTE_KEY + route.id);
      else await this.backInLine(route, entry);

      return { entry, requeues };
    });

    if (!moved) return;
    await clearJobMachine(createDb(this.env.DB), jobId, machineId);
    this.log.info("router.requeued", "job back in line: it never started on its machine", {
      routeId,
      machineId,
      jobId,
      reason: "not_started",
      requeues: moved.requeues,
    });

    if (moved.requeues > MAX_REQUEUES) await this.end(moved.entry, "runner_failed");
    else await this.drain();
  }

  // Notes how long a queued waiting job has had no machine online that could take it, and ends it
  // once that's NO_MACHINE_GIVE_UP_MS, so it doesn't sit queued for 24 hours. A job whose machines
  // are only busy keeps waiting. True when the job ended.
  private async noMachine(entry: WaitingJob, none: boolean, now: number): Promise<boolean> {
    if (entry.jobId === undefined) return false;

    if (!none) {
      if (entry.noMachineSince !== undefined)
        await this.ctx.storage.put(WAIT_KEY + entry.id, { ...entry, noMachineSince: undefined });

      return false;
    }

    if (entry.noMachineSince === undefined) {
      await this.ctx.storage.put(WAIT_KEY + entry.id, { ...entry, noMachineSince: now });

      return false;
    }

    if (now - entry.noMachineSince < NO_MACHINE_GIVE_UP_MS) return false;

    // Read again under the lock: a machine may have taken it meanwhile.
    const ended = await this.ctx.blockConcurrencyWhile(async () => {
      if (!(await this.ctx.storage.get(WAIT_KEY + entry.id))) return false;
      await this.ctx.storage.delete(WAIT_KEY + entry.id);

      return true;
    });

    if (ended) await this.end(entry, "no_machine");

    return ended;
  }

  // Ends a queued job no machine can take, with the reason, so its run finishes (StrandedJob logs
  // how it went).
  private async end(entry: WaitingJob, reason: StrandedReason) {
    await this.env.STRANDED_JOB.getByName(strandedJobName(entry.id, entry.jobId!)).start({
      routeId: entry.id,
      jobId: entry.jobId!,
      installationId: entry.job.installationId,
      repo: entry.job.repo,
      reason,
    });
  }

  // Ends a route whose job didn't reach its machine and puts the job back in line under the same
  // id, giving back the machine's slot.
  private async backInLine(route: StoredRoute, entry: WaitingJob) {
    await this.ctx.storage.delete(ROUTE_KEY + route.id);
    await this.ctx.storage.put(WAIT_KEY + route.id, { ...entry, jobId: route.jobId });
    await this.env.MACHINE_LINK.getByName(route.machineId).dropHold(route.id);
    await this.wakeIn(WAIT_POLL_MS);
  }

  // Tells each machine which of this workspace's jobs wait on it, when that changed since it was
  // last told, including machines no job waits on any more. `workspaceId` is unknown when no job
  // is left, and then comes from the last time.
  private async tellWaiting(waitingOn: Map<string, QueueEntry[]>, workspaceId?: string) {
    const told = await this.ctx.storage.get<WaitingTold>(WAITING_TOLD_KEY);
    const workspace = workspaceId ?? told?.workspaceId;
    const before = told?.machines ?? {};
    const ids = new Set([...Object.keys(before), ...waitingOn.keys()]);

    const said = (jobs: QueueEntry[] | number | undefined) =>
      jobs === undefined || (Array.isArray(jobs) && jobs.length === 0) ? "" : JSON.stringify(jobs);

    const changed = [...ids].filter((id) => said(waitingOn.get(id)) !== said(before[id]));

    if (!workspace || changed.length === 0) return;
    await Promise.all(
      changed.map(async (id) => {
        try {
          await this.env.MACHINE_LINK.getByName(id).setWaiting(workspace, waitingOn.get(id) ?? []);
        } catch (error) {
          this.log.warn("router.waiting_count_not_sent", "waiting count not sent to machine", {
            machineId: id,
            error,
          });
        }
      }),
    );
    const next: WaitingTold = { workspaceId: workspace, machines: Object.fromEntries(waitingOn) };
    await this.ctx.storage.put(WAITING_TOLD_KEY, next);
  }

  async alarm() {
    await this.drain();
  }

  // Looks for free slots again within `ms`, unless an earlier look is already set.
  private async wakeIn(ms: number) {
    const at = Date.now() + ms;
    const current = await this.ctx.storage.getAlarm();

    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Drops a waiting job that ended before any machine took it, such as a cancelled run. Its
   * `completed` webhook calls this.
   */
  async dropWaiting(routeId: string, job: QueuedJob): Promise<void> {
    const waiting = await this.ctx.storage.get<WaitingJob>(WAIT_KEY + routeId);

    if (!waiting || !canClaim(waiting, job)) return;
    await this.ctx.storage.delete(WAIT_KEY + routeId);
    // Drain counts the jobs left, so the machines it waited on hear one fewer.
    await this.wakeIn(0);
  }

  // Null when the runner type may take the job, marking it as the trial when it's due one; else
  // why it's skipped.
  private async checkHealth(id: string) {
    const state = await this.ctx.storage.get<LabelHealth>(HEALTH_KEY + id);
    const now = Date.now();
    const gate = healthGate(state, now);

    if (gate === "ok") return null;

    if (gate === "trial") {
      await this.ctx.storage.put(HEALTH_KEY + id, { ...state, trialAt: now });
      this.log.info("provider.health_trial", "trial job for an unhealthy runner type", {
        runnerType: id,
      });

      return null;
    }

    return gate;
  }

  // Null when a hosted provider may take the repo's job, marking it as the repo's trial when it's
  // due one; else why it can't. The installed-apps check only covers orgs (GitHub lists an org's
  // installed Apps, not a personal account's) and the providers in APP_CHECKED. Unknown never
  // skips.
  private async checkAccess(
    key: HostedProviderId,
    job: PickedJob,
    accountType: string | null,
    accountLogin: string | null,
  ): Promise<ProviderAccess | null> {
    if (accountType === "Organization" && accountLogin && APP_CHECKED.includes(key)) {
      const installed = await this.providerApps.get(
        job.installationId,
        APPS_TTL_MS,
        async () => {
          try {
            const token = await appInstallationToken(this.env, job.installationId);

            return providersOfAppSlugs(await orgAppSlugs(token, accountLogin));
          } catch (error) {
            this.log.warn("github.apps_unavailable", "org's installed apps unavailable", {
              installationId: job.installationId,
              error,
            });

            return null;
          }
        },
        (apps) => apps !== null,
      );

      if (installed && !installed.includes(key)) return { cause: "not_installed" };
    }

    const id = MISS_KEY + missId(key, job.repositoryId);
    const state = await this.ctx.storage.get<RepoMiss>(id);
    const now = Date.now();
    const gate = missGate(state, now);

    if (gate === "ok") return null;

    if (gate === "trial") {
      await this.ctx.storage.put(id, { ...state, trialAt: now });
      this.log.info("provider.repo_trial", "trial job for a provider that missed the repo", {
        provider: key,
        repositoryId: job.repositoryId,
      });

      return null;
    }

    return gate;
  }

  /** A job of the repo waited on the provider with no runner and was taken over. */
  async providerMissed(key: HostedProviderId, repositoryId: number): Promise<void> {
    const id = MISS_KEY + missId(key, repositoryId);
    const state = missed(await this.ctx.storage.get<RepoMiss>(id), Date.now());
    await this.ctx.storage.put(id, state);
    // Its next job there gets the minute again, not the slow-start wait.
    await this.ctx.storage.delete(SEEN_KEY + seenId(key, repositoryId));
    this.log.info("provider.repo_missed", "provider missed a job of the repo", {
      provider: key,
      repositoryId,
      retryAt: state.retryAt,
    });
  }

  /** A runner picked up a job of the repo on the provider: it can see the repo again. */
  async providerPicked(key: HostedProviderId, repositoryId: number): Promise<void> {
    await this.ctx.storage.put(SEEN_KEY + seenId(key, repositoryId), Date.now());
    const id = MISS_KEY + missId(key, repositoryId);

    if (await this.ctx.storage.delete(id))
      this.log.info("provider.repo_recovered", "provider picked up a job of the repo again", {
        provider: key,
        repositoryId,
      });
  }

  /** Whether the provider picked up a job of the repo within SEEN_TTL_MS, so it can see it. */
  async providerSeen(key: HostedProviderId, repositoryId: number): Promise<boolean> {
    const at = await this.ctx.storage.get<number>(SEEN_KEY + seenId(key, repositoryId));

    return at !== undefined && Date.now() - at < SEEN_TTL_MS;
  }

  /** The 15-minute sweep's recent jobs on hosted provider labels (sweepProviderHealth). */
  async updateHealth(jobs: JobSignal[], now: number): Promise<void> {
    const stored = await this.ctx.storage.list<LabelHealth>({ prefix: HEALTH_KEY });

    const states = new Map(
      [...stored].map(([key, state]) => [key.slice(HEALTH_KEY.length), state]),
    );

    const puts: Record<string, LabelHealth> = {};
    const deletes: string[] = [];

    for (const [id, state] of updateHealth(states, jobs, now)) {
      if (!state) {
        deletes.push(HEALTH_KEY + id);
        continue;
      }

      puts[HEALTH_KEY + id] = state;

      if ((state.trippedAt === null) !== (states.get(id)?.trippedAt == null))
        this.log.info(
          "provider.health_changed",
          state.trippedAt === null ? "runner type recovered" : "runner type unhealthy",
          { runnerType: id, healthy: state.trippedAt === null, misses: state.misses },
        );
    }

    // put() and delete() take at most 128 keys at a time; a workspace has far fewer runner types.
    if (Object.keys(puts).length) await this.ctx.storage.put(puts);

    if (deletes.length) await this.ctx.storage.delete(deletes);
  }

  /** The runner types the Router skips now, for the Router page. */
  async unhealthy() {
    const stored = await this.ctx.storage.list<LabelHealth>({ prefix: HEALTH_KEY });

    return [...stored.values()]
      .filter((state) => state.trippedAt !== null)
      .map(({ key, label, misses, retryAt }) => ({ key, label, misses, retryAt }));
  }

  /** "Try again now": clears a runner type, so jobs go to it again. */
  async clearHealth(key: string, label: string): Promise<void> {
    const id = HEALTH_KEY + healthId(key, label);
    const state = await this.ctx.storage.get<LabelHealth>(id);

    if (state?.trippedAt != null) await this.ctx.storage.put(id, cleared(state, Date.now()));
  }

  // Whether the workspace skips runners that aren't working (on unless turned off), read again
  // after a minute. A new pick reads it with the workspace (decide).
  private skipsUnhealthy(workspaceId: string) {
    return this.skipSetting.get(workspaceId, SPEND_TTL_MS, async () => {
      const [row] = await createDb(this.env.DB)
        .select({ skip: schema.workspace.skipUnhealthyRunners })
        .from(schema.workspace)
        .where(eq(schema.workspace.id, workspaceId))
        .limit(1);

      return row?.skip !== false;
    });
  }

  // Every machine failing jobs in setup or skipped for it, by machine id.
  private async machineHealth() {
    const stored = await this.ctx.storage.list<MachineHealth>({ prefix: MACHINE_HEALTH_KEY });

    return new Map(
      [...stored].map(([key, state]) => [key.slice(MACHINE_HEALTH_KEY.length), state]),
    );
  }

  /**
   * A job of this workspace finished on a machine: one that got past setup clears the machine, one
   * that failed in setup (or with a full disk) counts toward skipping it.
   */
  async machineJobEnded(machineId: string, outcome: MachineOutcome): Promise<void> {
    const id = MACHINE_HEALTH_KEY + machineId;
    const state = await this.ctx.storage.get<MachineHealth>(id);

    if (!state && outcome.passed) return;
    const next = afterJob(state, outcome, Date.now());

    if (next) await this.ctx.storage.put(id, next);
    else await this.ctx.storage.delete(id);

    if ((next?.trippedAt == null) === (state?.trippedAt == null)) return;
    const healthy = next?.trippedAt == null;
    this.log.info(
      "machine.health_changed",
      healthy ? "machine recovered" : "machine skipped for failing jobs in setup",
      { machineId, healthy, cause: next?.cause },
    );
    // Opens (or clears) the issue that emails the workspace's owners and admins
    // (src/operator/machine-issues.ts).
    const workspaceId = this.ctx.id?.name;

    if (workspaceId)
      await recordOutcomes(createDb(this.env.DB), [
        machineIssue(workspaceId, machineId, next ? unhealthyCauseText(next) : undefined),
      ]);
  }

  /** The machines the Router skips now, by machine id, for the Runners page. */
  async unhealthyMachines(): Promise<Record<string, UnhealthyMachine>> {
    const skipped: Record<string, UnhealthyMachine> = {};

    for (const [machineId, { trippedAt, cause, failures, retryAt }] of await this.machineHealth())
      if (trippedAt !== null) skipped[machineId] = { cause, failures, retryAt };

    return skipped;
  }

  /**
   * "Try again now": the machine's next job goes as its trial, without waiting for the timer. It
   * stays listed until a job gets past setup there.
   */
  async clearMachineHealth(machineId: string): Promise<void> {
    const id = MACHINE_HEALTH_KEY + machineId;
    const state = await this.ctx.storage.get<MachineHealth>(id);

    if (state?.trippedAt != null)
      await this.ctx.storage.put(id, { ...state, retryAt: Date.now(), trialAt: null });
  }

  // A route to a free machine with the job's labels whose sharing takes the job, else why none
  // could (unavailableMachines), or null.
  //
  // The slow reads (D1, GitHub, each machine's live status) happen first, with nothing locked, so
  // one workspace's picks run side by side and a slow GitHub call holds up only its own pick. Only
  // the choice and the route that reserves the machine run one at a time (reserve), against the
  // routes as they stand then, so two picks can't both take the same machine.
  //
  // A machine whose jobs keep failing in setup sits the pick out unless it's due its trial job
  // (src/routing/machine-health.ts), or `ignoreHealth`.
  private async pickMachine(
    job: PickedJob,
    {
      rerun,
      waiting,
      ignoreHealth = false,
      runners: only = job.machineRunners,
    }: { rerun?: Rerun; waiting?: Waiting; ignoreHealth?: boolean; runners?: MachineRunners } = {},
  ): Promise<MachinePick> {
    const db = createDb(this.env.DB);
    const health = ignoreHealth ? new Map<string, MachineHealth>() : await this.machineHealth();

    const machines = await db
      .select({
        id: schema.machine.id,
        name: schema.machine.name,
        os: schema.machine.os,
        arch: schema.machine.arch,
        isolatedOs: schema.machine.isolatedOs,
        isolatedArch: schema.machine.isolatedArch,
        cpuCores: schema.machine.cpuCores,
        vmCpus: schema.machine.vmCpus,
        pausedAt: schema.machine.pausedAt,
        source: schema.machine.source,
        installationId: schema.machine.installationId,
        githubRunnerId: schema.machine.githubRunnerId,
        githubRepositoryId: schema.machine.githubRepositoryId,
        routingLabel: schema.machine.routingLabel,
        githubLabels: schema.machine.githubLabels,
        sharing: schema.machine.sharing,
        ownerName: schema.user.name,
        ownerGithubId: schema.account.accountId,
      })
      .from(schema.machine)
      .leftJoin(schema.user, eq(schema.user.id, schema.machine.userId))
      // The owner's GitHub account, which `only_me` matches the job's starters against.
      .leftJoin(
        schema.account,
        and(
          eq(schema.account.userId, schema.machine.userId),
          eq(schema.account.providerId, "github"),
        ),
      )
      .where(
        and(
          // Its members' connected machines, wherever they enrolled them, and its own adopted
          // runners (#318). A connected machine can be in several workspaces, each with its own
          // Router, so reserve below also takes the machine's own hold (MachineLink.reserve).
          inWorkspace(db, job.workspaceId),
          isNull(schema.machine.revokedAt),
          or(
            isNotNull(schema.machine.tokenHash),
            and(eq(schema.machine.source, "github"), isNotNull(schema.machine.routingLabel)),
          ),
        ),
      );

    // An org runner only serves its own org's repos, so a runner added from another
    // installation never fits this job, and a repo runner only serves its own repo. An owner
    // with two GitHub accounts linked would list a machine twice: keep its first row.
    const seen = new Set<string>();

    // A re-run or a waiting job keeps its `rr-<id>` label, which only a connected machine's minted
    // runner carries.
    // A Self-hosted step narrowed to personal or shared runners sees only those.
    const fits = machines
      .filter((machine) => !seen.has(machine.id) && Boolean(seen.add(machine.id)))
      .filter((machine) => !only || machineRunnersOf(machine) === only)
      .filter(
        (machine) =>
          machine.source !== "github" ||
          (!rerun &&
            !waiting &&
            machine.installationId === job.installationId &&
            (machine.githubRepositoryId === null ||
              machine.githubRepositoryId === job.repositoryId)),
      );

    const pool = fits.map((machine) => ({
      id: machine.id,
      name: machine.name,
      labels:
        machine.source === "github"
          ? matchLabels(parseStoredLabels(machine.githubLabels))
          : machineLabels(machine),
      isolatedLabels: isolatedLabels(machine),
      ...machineCpus(machine),
      paused: machine.pausedAt !== null,
      sharing: machine.sharing,
      ownerGithubId: githubId(machine.ownerGithubId),
      ownerName: machine.ownerName,
    }));

    // Paused machines can't be picked, so there's no need to ask for their live status.
    // Nor for those whose sharing won't take this job. A machine this Router already holds may
    // still have a free slot, so held ones are asked too (reserve counts them under the lock).
    const admitted = fits.filter(
      (machine) =>
        machine.pausedAt === null &&
        admits(
          pool.find((entry) => entry.id === machine.id)!,
          job,
        ),
    );

    // A connected machine shared with anyone only takes the job if its owner can read the repo.
    // A runner added from GitHub is the org's own, already limited by its runner group. Only
    // machines with the job's labels are asked about, since no other could take it anyway.
    const readable = await Promise.all(
      admitted.map((machine) => {
        const entry = pool.find((e) => e.id === machine.id)!;

        if (machine.source === "github" || !needsOwnerAccess(entry, job)) return true;

        if (!fitsLabels(entry, machineWant(job))) return false;

        return this.ownerCanRead(machine.id, entry.ownerGithubId ?? null, job);
      }),
    );

    const now = Date.now();
    // The ones with the job's labels that are skipped for failing jobs in setup, and those due
    // their trial job.
    const unhealthy: MachineUnhealthy[] = [];
    const trials = new Map<string, MachineHealth>();

    const live = admitted.filter((machine, index) => {
      if (readable[index] !== true) return false;
      const state = health.get(machine.id);
      const gate = machineGate(state, now);

      if (gate === "trial") trials.set(machine.id, state!);

      if (gate !== "skip") return true;
      const entry = pool.find((e) => e.id === machine.id)!;

      if (fitsLabels(entry, machineWant(job))) unhealthy.push(unhealthyOf(state!, entry.name));

      return false;
    });

    const added = live.filter((machine) => machine.source === "github");

    const [orgRunners, repoRunners] = await Promise.all([
      added.some((machine) => machine.githubRepositoryId === null) ? this.orgRunners(job) : null,
      added.some((machine) => machine.githubRepositoryId !== null) ? this.repoRunners(job) : null,
    ]);

    const runners = orgRunners === "rate_limited" ? null : orgRunners;
    const repoList = repoRunners === "rate_limited" ? null : repoRunners;

    // GitHub's API limit kept a machine out of this pick: when nothing else takes the job, the
    // pick says so instead of reporting no idle machine.
    const rateLimited =
      orgRunners === "rate_limited" ||
      repoRunners === "rate_limited" ||
      readable.includes("rate_limited");

    const candidates: Candidate[] = await Promise.all(
      live.map(async (machine): Promise<Candidate> => {
        const { ownerName: _, ...base } = pool.find((entry) => entry.id === machine.id)!;

        if (machine.source !== "github")
          return { ...base, ...(await this.env.MACHINE_LINK.getByName(machine.id).status()) };

        // A repo runner has no runner group: it takes its own repo's jobs, which fits checked.
        const runner = (machine.githubRepositoryId === null ? runners?.runners : repoList)?.find(
          (r) => r.id === machine.githubRunnerId,
        );

        return {
          ...base,
          ...runnerStatus(runner, runner && runners?.access.get(runner.id), {
            id: job.repositoryId,
            private: job.private,
          }),
        };
      }),
    );

    const routingLabels = new Map(fits.map((m) => [m.id, m.routingLabel ?? undefined]));
    // The OS of each machine's two places, for the route to say where its job goes.
    const places = new Map(fits.map((m) => [m.id, { host: m.os, vm: m.isolatedOs }]));

    const reserved = await this.reserve(
      job,
      candidates,
      routingLabels,
      places,
      rerun,
      waiting,
      trials,
    );

    if (reserved) return reserved;

    if (rateLimited) return { rateLimited: true };

    // A re-run whose machines are offline or paused could still be taken once one is back, so it
    // waits in line (Router.reroute) instead of being refused like a re-run nothing fits.
    if (
      rerun &&
      pool.some((machine) => fitsLabels(machine, machineWant(job)) && admits(machine, job))
    )
      return { offline: true };

    if (unhealthy.length > 0) return { unhealthy };

    return unavailableMachines(pool, machineWant(job), job);
  }

  // Chooses among the candidates and stores the route that holds the chosen machine, one pick at a
  // time. The only I/O is storage and the chosen machine's MachineLink hold, so the lock is held
  // for milliseconds. When none has a free slot, the full ones that fit (fullMachines), else null.
  private reserve(
    job: PickedJob,
    candidates: Candidate[],
    routingLabels: Map<string, string | undefined>,
    places: Map<string, { host: string | null; vm: string | null }>,
    rerun?: Rerun,
    waiting?: Waiting,
    // Machines due a trial job: the one chosen is marked as having its trial out.
    trials?: Map<string, MachineHealth>,
  ): Promise<MachinePick | null> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const routes = await this.routes(now);
      // Checked again under the lock: another job may have taken the route since.
      const prior = rerun && routes.find((r) => r.id === rerun.routeId);

      if (rerun && !mayReroute(prior, rerun)) return null;

      // Read again under the lock: another drain may have given the waiting job a machine since,
      // or its `queued` webhook said which job it is (claim).
      const waitingNow = waiting
        ? await this.ctx.storage.get<WaitingJob>(WAIT_KEY + waiting.id)
        : undefined;

      if (waiting && !waitingNow) return null;
      const held = heldSlots(routes, now);
      const picked = lastPicked(routes);
      const routeId = rerun?.routeId ?? waiting?.id ?? newRouteId();
      // The job behind the route, when it's already queued (a re-run, or a waiting job claimed).
      const jobId = rerun?.jobId ?? waitingNow?.jobId;
      // A re-run tries the machine it ran on first, then any other that fits. So does a retry,
      // unless it's meant for another runner: then the machine it failed on goes last.
      const failedOn = job.retry?.failedMachineId;
      const avoid = waitingNow?.avoid ?? (job.retry?.runner === "other" ? failedOn : undefined);
      const preferredId = prior?.machineId ?? (avoid ? undefined : failedOn);
      const preferred = candidates.filter((c) => c.id === preferredId);
      const others = candidates.filter((c) => c.id !== avoid);
      const avoided = candidates.filter((c) => c.id === avoid);

      const choose = (from: Candidate[], taken: HeldSlots) =>
        chooseMachine(from, taken, picked, machineWant(job), job);

      // This Router's held routes count against each machine's slots, and a machine whose
      // MachineLink refused the hold counts as full.
      const withTaken = (taken: Set<string>): HeldSlots =>
        new Map([...held, ...[...taken].map((id) => [id, Infinity] as const)]);

      let refused = new Set<string>();

      // A connected machine may also be in other workspaces, so its own MachineLink holds a slot
      // for this route too, counting every workspace's holds: if the others took the last slot,
      // try the next machine. A runner added from GitHub belongs to one installation, so to this
      // workspace alone, and the lock here is enough.
      const machine = await chooseAndHold(
        (taken) => {
          refused = taken;

          return (
            choose(preferred, withTaken(taken)) ??
            choose(others, withTaken(taken)) ??
            choose(avoided, withTaken(taken))
          );
        },
        async (candidate) =>
          routingLabels.get(candidate.id) !== undefined ||
          this.env.MACHINE_LINK.getByName(candidate.id).reserve({
            routeId,
            workspaceId: job.workspaceId,
          }),
      );

      if (!machine) {
        const full = fullMachines(candidates, withTaken(refused), machineWant(job), job);

        if (!full) return null;
        const machineIds = readyMachines(candidates, machineWant(job), job).map((m) => m.id);

        return { full, machineIds };
      }

      const routingLabel = routingLabels.get(machine.id);
      const isolated = runsIsolated(machine, machineWant(job), job.github);
      const os = places.get(machine.id)?.[isolated ? "vm" : "host"];

      const route: StoredRoute = {
        id: routeId,
        machineId: machine.id,
        machineName: machine.name,
        installationId: job.installationId,
        repo: job.repo,
        repositoryId: job.repositoryId,
        runId: job.runId,
        createdAt: now,
        // A re-run's or claimed waiting job is already queued, so it claims the route here.
        state: jobId === undefined ? "reserved" : "dispatched",
        ...(jobId !== undefined && { jobId }),
        ...((rerun ?? waitingNow)?.runAttempt !== undefined && {
          runAttempt: (rerun ?? waitingNow)!.runAttempt,
        }),
        ...(routingLabel ? { routingLabel } : { job }),
        ...(waitingNow?.requeues && { requeues: waitingNow.requeues }),
        ...(os ? { os } : {}),
        ...(isolated ? { isolated: true } : {}),
      };

      await this.ctx.storage.put(ROUTE_KEY + route.id, route);

      if (waiting) await this.ctx.storage.delete(WAIT_KEY + waiting.id);
      const trial = trials?.get(machine.id);

      if (trial) {
        await this.ctx.storage.put(MACHINE_HEALTH_KEY + machine.id, { ...trial, trialAt: now });
        this.log.info("machine.health_trial", "trial job for a machine failing jobs in setup", {
          machineId: machine.id,
        });
      }

      return routingLabel ?? routeLabel(route.id);
    });
  }

  // The job's org's self-hosted runners, read within the last few seconds, with their group access
  // (cached), or null when GitHub can't be reached (`rate_limited` when it refused for the API
  // limit): added runners then sit this pick out. A personal account has none.
  private async orgRunners(
    job: PickedJob,
  ): Promise<
    { runners: GitHubRunner[]; access: Map<number, GroupAccess> } | null | "rate_limited"
  > {
    const org = job.repo.split("/")[0];

    try {
      // A personal account has no org runners, only repo runners (repoRunners).
      const scope = await installationRunnerScope(
        createDb(this.env.DB),
        job.installationId,
        job.repo,
      );

      if (scope.kind === "repo") return { runners: [], access: new Map() };

      const runners = await this.runnerList(PICK_RUNNER_LIST_TTL_MS, job.installationId, {
        kind: "org",
        org,
      });

      const readAccess = async () =>
        fetchGroupAccess(await appInstallationToken(this.env, job.installationId), org, runners);

      let access = await this.groupAccess.get(job.installationId, GROUP_ACCESS_TTL_MS, readAccess);

      // A runner added since: read the groups again.
      if (!runners.every((runner) => access.has(runner.id))) {
        this.groupAccess.forget(job.installationId);
        access = await this.groupAccess.get(job.installationId, GROUP_ACCESS_TTL_MS, readAccess);
      }

      return { runners, access };
    } catch (error) {
      return runnersUnavailable(job, error);
    }
  }

  // The runners registered on the job's own repo, read within the last few seconds, or as
  // orgRunners when GitHub can't be reached.
  private async repoRunners(job: PickedJob): Promise<GitHubRunner[] | null | "rate_limited"> {
    try {
      return await this.runnerList(PICK_RUNNER_LIST_TTL_MS, job.installationId, {
        kind: "repo",
        repo: job.repo,
      });
    } catch (error) {
      return runnersUnavailable(job, error);
    }
  }

  /**
   * Claims the route a pick made to a runner added from GitHub, for the `queued` job that carries
   * the runner's label: same machine, repo and run, not yet claimed by another job. Nothing is
   * minted; GitHub delivers the job to the runner. Null when no route fits (the label was used by
   * hand, or the route expired). A redelivery returns the same route.
   */
  async claimRunner(machineId: string, job: QueuedJob): Promise<Route | null> {
    const now = Date.now();

    const routes = (await this.routes(now))
      .filter((route) => route.machineId === machineId && route.state !== "done")
      .filter((route) => canClaim(route, job))
      // The job's own claim first (a redelivery), then the oldest open route.
      .sort(
        (a, b) =>
          Number(b.jobId === job.jobId) - Number(a.jobId === job.jobId) ||
          a.createdAt - b.createdAt,
      );

    const route = routes[0];

    if (!route) return null;
    const claimed: Route = { ...route, jobId: job.jobId, state: "dispatched" };
    await this.ctx.storage.put(ROUTE_KEY + route.id, claimed);

    return claimed;
  }

  /**
   * Ends the route a job on an added runner claimed, once GitHub says the job started (or
   * finished): the runner's own busy status covers it from then on. Returns the machine id when a
   * route matched, for the Activity page.
   */
  async releaseRunnerJob(machineId: string, job: QueuedJob): Promise<string | null> {
    const routes = await this.routes(Date.now());
    const route = routes.find((r) => r.machineId === machineId && r.jobId === job.jobId);

    if (!route) return null;

    if (route.state !== "done")
      await this.ctx.storage.put(ROUTE_KEY + route.id, { ...route, state: "done" });

    return machineId;
  }

  /**
   * The route a queued `rr-<id>` job may run on, or null when the label is unknown, expired, or
   * belongs to another repo, run or job, or once the machine has taken the job. Claiming again with the same job returns the route again,
   * so a redelivered webhook can retry the hand-off.
   */
  async claim(routeId: string, job: QueuedJob): Promise<Route | "waiting" | null> {
    // A job still waiting for a machine: drain sends it once a machine takes it.
    const waited = await this.claimWaiting(routeId, job);

    if (waited === null) return null;

    if (waited) {
      await this.drain();

      return waited;
    }

    const route = await this.ctx.storage.get<Route>(ROUTE_KEY + routeId);

    if (!route || route.state === "done" || Date.now() - route.createdAt > ROUTE_TTL_MS)
      return null;

    // A route to an added GitHub runner is claimed by the runner's own label (claimRunner).
    if (route.routingLabel || !canClaim(route, job)) return null;

    const claimed: Route = {
      ...route,
      jobId: job.jobId,
      state: route.state === "reserved" ? "dispatched" : route.state,
    };

    await this.ctx.storage.put(ROUTE_KEY + routeId, claimed);

    return claimed;
  }

  // Notes which job a waiting route's label went to, so drain sends it once a machine takes it.
  // Undefined when the route isn't waiting, null when the job isn't its run's. Under the same lock
  // as reserve, so a machine taking the job meanwhile can't miss which job it is; only a waiting
  // route takes the lock.
  private async claimWaiting(routeId: string, job: QueuedJob) {
    if (!(await this.ctx.storage.get(WAIT_KEY + routeId))) return undefined;
    // Outside the lock: the name only labels the job in its machines' queue.
    const named = await jobName(createDb(this.env.DB), job.jobId).catch(() => undefined);

    return this.ctx.blockConcurrencyWhile(async () => {
      const waiting = await this.ctx.storage.get<WaitingJob>(WAIT_KEY + routeId);

      if (!waiting) return undefined;

      if (!canClaim(waiting, job)) return null;
      await this.ctx.storage.put(WAIT_KEY + routeId, { ...waiting, ...named, jobId: job.jobId });

      return "waiting" as const;
    });
  }

  /**
   * Routes a re-run job again on its old `rr-<id>` label. "Re-run failed jobs" doesn't re-run the
   * relay, so the job comes back on the label the earlier attempt's pick answered, whose route is
   * done or expired. When that pick was this run's (earlierPick), the route is made again under the
   * same id for this job, with that pick's inputs and this attempt's starters: the machine it ran
   * on if that one is free, else any machine the relay's labels and sharing allow. Returns the
   * claimed route, "waiting" when every machine that fits is full, offline or paused (it waits in
   * line like a new pick, and drain ends it if none comes back), or null when the label wasn't this
   * run's pick, no machine's labels and sharing allow the job, or another job of this attempt
   * already did.
   */
  async reroute(
    routeId: string,
    queued: QueuedJob & {
      runAttempt: number;
      workspaceId: string;
      installationId: number;
      repo: string;
    },
  ): Promise<Route | "waiting" | null> {
    const { runAttempt, installationId, repo: fullName } = queued;

    if (runAttempt <= 1) return null;
    const db = createDb(this.env.DB);
    const key = { repositoryId: queued.repositoryId, runId: queued.runId, runAttempt };

    const [pick, repo, { order }] = await Promise.all([
      earlierPick(db, { ...key, label: routeLabel(routeId) }),
      findRepo(db, installationId, fullName),
      resolveRunnerOrder(db, queued.workspaceId, queued.repositoryId),
    ]);

    if (!pick || !repo) return null;
    // A re-run keeps to the kind of machine the order takes now, when it takes only one.
    const machineRunners = orderMachineRunners(order);

    const rerun: Rerun = {
      routeId,
      jobId: queued.jobId,
      ...key,
      pickedAttempt: pick.runAttempt,
    };

    const stored = await this.ctx.storage.get<Route>(ROUTE_KEY + routeId);

    if (!mayReroute(stored, rerun)) return null;
    // Sharing only needs who started the run, which the pick knows: `only_me` takes any re-run of
    // its owner's run, whoever re-ran it (admits). Who re-ran it is known only once this attempt's
    // workflow_run arrives, which can come after the `queued` webhook; until then it's null.
    const starters = await runStartersForJobs(db, [key], new Map([[jobKey(key), pick]]), jobKey);

    const job: PickedJob = {
      workspaceId: queued.workspaceId,
      installationId,
      repositoryId: repo.id,
      repo: fullName,
      runId: queued.runId,
      private: repo.private,
      ...pick.inputs,
      startedBy: pick.startedBy,
      triggeredBy: starters.get(jobKey(key))?.triggeredBy ?? null,
      runAttempt,
      ...(machineRunners && { machineRunners }),
    };

    const startedAt = Date.now();

    const answered = await this.pickMachine(job, {
      rerun,
      ignoreHealth: !(await this.skipsUnhealthy(job.workspaceId)),
    });

    const logRerun = (result: "routed" | "waiting" | "no_runner") =>
      baseLog[result === "no_runner" ? "warn" : "info"]("routing.decision", `re-run ${result}`, {
        workspaceId: job.workspaceId,
        installationId,
        repo: fullName,
        runId: queued.runId,
        jobId: queued.jobId,
        runAttempt,
        rerun: true,
        result,
        step: "machine",
        runnerKind: "machine",
        routeId,
        reason: result === "routed" ? undefined : "no_machine",
        private: job.private,
        decideMs: Date.now() - startedAt,
      });

    // Every machine that fits is full, or offline or paused (one may be back soon: a deploy drops
    // every machine's socket for a moment): the re-run waits in line on its label, like a new
    // pick. drain ends it once no machine that fits has been online for NO_MACHINE_GIVE_UP_MS.
    if (
      answered &&
      typeof answered !== "string" &&
      ("full" in answered || "offline" in answered || "rateLimited" in answered)
    ) {
      const waiting: WaitingJob = {
        id: routeId,
        queuedAt: Date.now(),
        repositoryId: queued.repositoryId,
        runId: queued.runId,
        jobId: queued.jobId,
        runAttempt,
        job,
      };

      // Checked again under the lock: another job of this attempt may have taken the route since.
      const queuedNow = await this.ctx.blockConcurrencyWhile(async () => {
        const now = Date.now();
        const prior = (await this.routes(now)).find((route) => route.id === routeId);

        if (!mayReroute(prior, rerun)) return false;
        await this.ctx.storage.put(WAIT_KEY + routeId, waiting);

        return true;
      });

      if (!queuedNow) return null;
      await this.wakeIn(WAIT_POLL_MS);
      logRerun("waiting");

      return "waiting";
    }

    if (typeof answered !== "string") {
      logRerun("no_runner");

      return null;
    }

    logRerun("routed");

    return (await this.ctx.storage.get<Route>(ROUTE_KEY + routeId)) ?? null;
  }

  /**
   * The machine a route sent `job` to, without claiming anything: for the Activity page, when a
   * job's later webhooks arrive before (or without) its `queued` one. Null when the route is
   * unknown, expired, or belongs to another repo, run or job.
   */
  async machineFor(routeId: string, job: QueuedJob): Promise<string | null> {
    const route = await this.ctx.storage.get<Route>(ROUTE_KEY + routeId);

    if (!route || Date.now() - route.createdAt > ROUTE_TTL_MS || !canClaim(route, job)) return null;

    return route.machineId;
  }

  /**
   * Whether the Router still has `job` in hand on its `rr-<routeId>` label, for the orphaned job
   * sweep (src/routing/orphaned-jobs.ts): it waits in line for a machine slot (full machines are not stuck),
   * or a live route was claimed by it or can still be. Reads storage only.
   */
  async holds(routeId: string, job: QueuedJob): Promise<boolean> {
    const now = Date.now();

    const [waiting, route] = await Promise.all([
      this.ctx.storage.get<WaitingJob>(WAIT_KEY + routeId),
      this.ctx.storage.get<Route>(ROUTE_KEY + routeId),
    ]);

    if (waiting && now - waiting.queuedAt <= ROUTE_TTL_MS && canClaim(waiting, job)) return true;

    return (
      !!route &&
      route.state !== "done" &&
      now - route.createdAt <= ROUTE_TTL_MS &&
      canClaim(route, job)
    );
  }

  /**
   * Stops a route holding its machine. MachineLink calls this when the machine reports in, and
   * gets back the job the route was claimed by.
   */
  async release(routeId: string): Promise<number | undefined> {
    const route = await this.ctx.storage.get<Route>(ROUTE_KEY + routeId);

    if (route && route.state !== "done")
      await this.ctx.storage.put(ROUTE_KEY + routeId, { ...route, state: "done" });

    // A job ending may free a slot for one that waits.
    if ((await this.ctx.storage.list({ prefix: WAIT_KEY, limit: 1 })).size > 0)
      await this.wakeIn(1_000);

    return route?.jobId;
  }

  /**
   * Wipes every route kept for the workspace. Operator deletes call this (src/operator/admin-delete.ts):
   * expired routes are only dropped when the Router is called again, which a deleted workspace's
   * never is.
   */
  async purge(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  // Every route still kept, after dropping the expired ones.
  private async routes(now: number) {
    const stored = await this.ctx.storage.list<Route>({ prefix: ROUTE_KEY });
    const expired = [...stored].filter(([, r]) => now - r.createdAt > ROUTE_TTL_MS).map(([k]) => k);

    // delete() takes at most 128 keys at a time.
    if (expired.length) await this.ctx.storage.delete(expired.slice(0, 128));

    return [...stored.values()].filter((r) => now - r.createdAt <= ROUTE_TTL_MS);
  }
}

// Logs a failed runner list read for a pick: `rate_limited` when GitHub refused for the API limit.
function runnersUnavailable(job: PickedJob, error: unknown) {
  baseLog.warn("github.runners_unavailable", "github runners unavailable", {
    workspaceId: job.workspaceId,
    installationId: job.installationId,
    repo: job.repo,
    rateLimited: error instanceof GitHubRateLimitError,
    error,
  });

  return error instanceof GitHubRateLimitError ? ("rate_limited" as const) : null;
}

// The machines a live route still holds.
// Better Auth keeps a GitHub account's id as text.
function githubId(accountId: string | null): number | null {
  const id = Number(accountId);

  return accountId && Number.isSafeInteger(id) && id > 0 ? id : null;
}

// Which machines a waiting job can use, as far as its line order goes: the same labels, repo and
// starters fit the same machines.
function wantsKey(job: PickedJob): string {
  return JSON.stringify([
    job.machineRunners,
    job.machine,
    job.cpus,
    job.repositoryId,
    job.startedBy?.id,
    job.triggeredBy?.id,
  ]);
}

// A route's job as a waiting entry, keeping its place in line and how often it was requeued.
function waitingFrom(route: StoredRoute, job: PickedJob): WaitingJob {
  return {
    id: route.id,
    queuedAt: route.createdAt,
    repositoryId: route.repositoryId,
    runId: route.runId,
    ...(route.jobId !== undefined && { jobId: route.jobId }),
    ...(route.runAttempt !== undefined && { runAttempt: route.runAttempt }),
    job,
    ...(route.requeues && { requeues: route.requeues }),
  };
}

/**
 * The `routing.decision` line: one per routing decision, the wide event routing dashboards count.
 * `result` is `routed`, `waiting` (every machine that fits is full, so the job waits for a slot)
 * or `no_runner`; `reason` is the skip that mattered most when it didn't route; `step` is the
 * runner order's step that took it.
 */
function logDecision(job: PickedJob, decision: RouteDecision, decideMs: number) {
  const routed = decision.runner !== null;
  const result = !routed ? "no_runner" : decision.waited ? "waiting" : "routed";
  const step = routed ? decision.step : undefined;

  const fields = {
    result,
    step,
    runnerKind:
      step === undefined ? undefined : step === "machine" || step === "github" ? step : "provider",
    // A machine route's label is per route; other runners' labels are worth grouping by.
    runner: routed && step !== "machine" ? decision.runner : undefined,
    routeId:
      routed && step === "machine"
        ? (routeIdFromLabels([decision.runner]) ?? undefined)
        : undefined,
    // A waiting job's machines are full; waitingDecision drops that skip from the list.
    reason:
      result === "waiting"
        ? "machine_full"
        : result === "no_runner"
          ? (topSkip(decision.skipped)?.reason ?? "not_configured")
          : undefined,
    skipped: decision.skipped.map(({ key, reason }) => `${key}:${reason}`),
    ownOrder: Boolean(decision.ownOrder),
    retry: Boolean(job.retry),
    private: job.private,
    size: job.size,
    runAttempt: job.runAttempt,
    decideMs,
  };

  if (result === "no_runner") baseLog.warn("routing.decision", "no runner for the job", fields);
  else baseLog.info("routing.decision", `job ${result}`, fields);
}
