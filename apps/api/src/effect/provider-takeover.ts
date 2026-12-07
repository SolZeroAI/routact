import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import { eq } from "drizzle-orm";
import type { HostedProviderId } from "@kinhin-relay/providers";
import { createDb, schema, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import {
  rerunJob,
  runAttemptStatus,
  runAttemptTriggeringActor,
  workflowJobRunner,
} from "../github/actions-api.ts";
import { workspaceInstallationToken } from "../github/workspace-token.ts";
import { recordEvent } from "../ingest/activity-log.ts";
import {
  isTakeoverRunner,
  MAX_TAKEOVER_ATTEMPT,
  MAX_TAKEOVER_TRIES,
  RERUN_GIVE_UP_MS,
  RERUN_POLL_MS,
  SLOW_CHECK_MS,
  SLOW_START_MS,
  TAKEOVER_WAIT_MS,
  takenByMistakeMessage,
  takeoverMessage,
  takeoverRunnerName,
} from "../routing/provider-takeover.ts";
import { routedRun } from "../routing/retries.ts";
import { jobContext } from "../routing/routing.ts";
import type { ClaimedJob } from "../routing/runner-protocol.ts";
import { store, stored, wakeAt } from "./durable-storage.ts";
import { endOfferedJob } from "./one-job-runner.ts";
import { WorkerEnv } from "./worker-env.ts";

export interface TakeoverWork {
  jobId: number;
  jobName: string;
  workflow: string | null;
  installationId: number;
  workspaceId: string;
  repo: string;
  repositoryId: number;
  runId: number;
  runAttempt: number;
  key: HostedProviderId;
  label: string;
  // When GitHub queued the job (epoch ms).
  queuedAt: number;
}

export type Phase = "takeover" | "rerun";

type RouterStub = ReturnType<Env["ROUTER"]["getByName"]>;

type JobRunner = Awaited<ReturnType<typeof workflowJobRunner>>;

// Through an async function, so a call that hands back a plain value (a stubbed RPC method) still
// settles as a promise.
const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise(async () => run());
const answer = <A extends string>(result: A) => Effect.succeed(result);

// Whether the claimed job is the one the takeover came for, by its run and name (a job of a
// called workflow may be named with or without its caller's "caller / " prefix). A job message
// without its github context counts as it.
function isJob(job: ClaimedJob, work: TakeoverWork) {
  const offered = job.message.jobDisplayName;

  const sameName = () =>
    offered === work.jobName ||
    offered.endsWith(` / ${work.jobName}`) ||
    work.jobName.endsWith(` / ${offered}`);

  return Option.fromNullishOr(jobContext(job.message.contextData)).pipe(
    Option.match({
      onNone: () => true,
      onSome: (context) => context.runId === work.runId && sameName(),
    }),
  );
}

// Ends the job, then moves on to re-running its relay once the run finishes, unless this attempt
// is already a re-run of one.
function toRerun(work: TakeoverWork) {
  const rerunNext = store({ phase: "rerun" satisfies Phase }).pipe(
    Effect.andThen(wakeAt(Date.now() + RERUN_POLL_MS)),
    Effect.map(() => "ended" as const),
  );

  return Match.value(work.runAttempt >= MAX_TAKEOVER_ATTEMPT).pipe(
    Match.when(true, () => answer("ended_no_rerun")),
    Match.orElse(() => rerunNext),
  );
}

// The job left the queue. Another job's takeover runner was offered this one and ended it: re-run
// the relay, but the provider didn't miss it. A runner took it, so the provider can see the repo.
// One cancelled while queued says nothing either way.
function leftQueue(router: RouterStub, work: TakeoverWork, job: JobRunner) {
  const picked = attempt(() => router.providerPicked(work.key, work.repositoryId)).pipe(
    Effect.map(() => "picked_up" as const),
  );

  const unpicked = Match.value(job).pipe(
    Match.when(Match.null, () => answer("gone")),
    Match.orElse(() => answer("picked_up")),
  );

  return Match.value(job?.runnerName ?? null).pipe(
    Match.when(Match.null, () => unpicked),
    Match.when(isTakeoverRunner, () => toRerun(work)),
    Match.orElse(() => picked),
  );
}

// GitHub offered the runner a job that queued since, not this one, and that job's own takeover
// re-runs it. A provider that can see the repo is likely busy with a burst on this label, so stop
// rather than end more of it; otherwise try again, a few times at most.
const tookOther = Effect.fnUntraced(function* (slow: boolean) {
  const tries = ((yield* stored<number>("tries")) ?? 0) + 1;

  yield* store({ tries });

  const again = wakeAt(Date.now() + SLOW_CHECK_MS).pipe(Effect.map(() => "took_other" as const));

  return yield* Match.value(slow || tries >= MAX_TAKEOVER_TRIES).pipe(
    Match.when(true, () => answer("took_other_stopped")),
    Match.orElse(() => again),
  );
});

// Registers a one-job runner on the job's label for the repo, and fails the job GitHub offers it.
// GitHub may offer another job on the same label instead, often one that queued a moment ago
// while the stuck one waits on a provider runner GitHub already gave it. The runner can't hand a
// claimed job back, so that one is failed too, saying so, and its own takeover re-runs it.
function endJob(db: Db, token: string, work: TakeoverWork, slow: boolean) {
  const ending = (job: ClaimedJob) =>
    Match.value(isJob(job, work)).pipe(
      Match.when(true, () => ({
        error: takeoverMessage(work.key, slow),
        result: "ended" as const,
      })),
      Match.orElse(() => ({
        error: takenByMistakeMessage(work.key),
        result: "took_other" as const,
      })),
    );

  return endOfferedJob(
    {
      db,
      token,
      installationId: work.installationId,
      repo: work.repo,
      name: takeoverRunnerName(work.jobId),
      labels: [work.label],
      waitMs: TAKEOVER_WAIT_MS,
      cleanupEvent: "takeover.cleanup_failed",
      logFields: { msg: "kinhin-relay takeover runner registered on the org", jobId: work.jobId },
    },
    ending,
  );
}

// The job is still queued. A provider that ran a job of this repo lately can see it: give it
// longer to start. Otherwise end it, skip the provider for the repo and re-run the relay.
const stillQueued = Effect.fnUntraced(function* (
  db: Db,
  token: string,
  router: RouterStub,
  work: TakeoverWork,
) {
  const waited = Date.now() - work.queuedAt;
  const slow = yield* attempt(() => router.providerSeen(work.key, work.repositoryId));
  const nextCheck = Math.min(Date.now() + SLOW_CHECK_MS, work.queuedAt + SLOW_START_MS);
  const slowStart = wakeAt(nextCheck).pipe(Effect.map(() => "slow_start" as const));

  const missed = attempt(() => router.providerMissed(work.key, work.repositoryId)).pipe(
    Effect.andThen(toRerun(work)),
  );

  const ended = (result: "ended" | "took_other" | "no_job") =>
    Match.value(result).pipe(
      Match.when("took_other", () => tookOther(slow)),
      Match.when("ended", () => missed),
      Match.orElse(answer),
    );

  const end = endJob(db, token, work, slow).pipe(Effect.flatMap(ended));

  return yield* Match.value(slow && waited < SLOW_START_MS).pipe(
    Match.when(true, () => slowStart),
    Match.orElse(() => end),
  );
});

const checkJob = Effect.fnUntraced(function* (env: Env, db: Db, work: TakeoverWork) {
  const token = yield* attempt(() =>
    workspaceInstallationToken(env, work.workspaceId, work.installationId),
  );

  const router = env.ROUTER.getByName(work.workspaceId);
  const job = yield* attempt(() => workflowJobRunner(token, work.repo, work.jobId));
  const queued = stillQueued(db, token, router, work);

  return yield* Match.value(job?.status === "queued").pipe(
    Match.when(true, () => queued),
    Match.orElse(() => leftQueue(router, work, job)),
  );
});

// A minute after the job queued: did a runner take it? "Skip runners that stop picking up jobs"
// off means the workspace wants its jobs to wait.
const takeover = Effect.fnUntraced(function* (work: TakeoverWork) {
  const env: Env = yield* WorkerEnv;
  const db = createDb(env.DB);

  const [workspace] = yield* attempt(() =>
    db
      .select({ skip: schema.workspace.skipUnhealthyRunners })
      .from(schema.workspace)
      .where(eq(schema.workspace.id, work.workspaceId))
      .limit(1),
  );

  const check = checkJob(env, db, work);

  return yield* Match.value(workspace?.skip === false).pipe(
    Match.when(true, () => answer("off")),
    Match.orElse(() => check),
  );
});

// Re-runs the relay: the re-run's error, or null when GitHub accepted it.
function requestRerun(token: string, work: TakeoverWork, relayId: number) {
  return attempt(() => rerunJob(token, work.repo, relayId)).pipe(
    Effect.catch((caught) => Effect.succeed(errorMessage(caught.cause))),
  );
}

function rerunRecorded(db: Db, work: TakeoverWork) {
  return attempt(() =>
    recordEvent(db, {
      workspaceId: work.workspaceId,
      type: "job.retried",
      data: {
        repository: work.repo,
        runId: work.runId,
        runAttempt: work.runAttempt,
        workflow: work.workflow,
        job: work.jobName,
        kind: "provider_missed",
        runner: "other",
        failedOn: work.label,
      },
    }),
  ).pipe(Effect.map(() => "rerun"));
}

// Written to job_retry first, like an automatic retry, so a retry of the same attempt can't also
// re-run it, and the retry's pick moves the provider that missed to the end of the order.
const rerunRelay = Effect.fnUntraced(function* (
  db: Db,
  token: string,
  work: TakeoverWork,
  relayId: number,
) {
  const triggeredBy = yield* attempt(() =>
    runAttemptTriggeringActor(token, work.repo, work.runId, work.runAttempt),
  ).pipe(Effect.orElseSucceed(() => null));

  const table = schema.jobRetry;

  const [record] = yield* attempt(() =>
    db
      .insert(table)
      .values({
        workspaceId: work.workspaceId,
        repositoryId: work.repositoryId,
        runId: work.runId,
        runAttempt: work.runAttempt,
        jobId: work.jobId,
        relayJobId: relayId,
        kind: "provider_missed",
        runner: "other",
        failedStep: work.key,
        failedMachineId: null,
        triggeredById: triggeredBy?.id ?? null,
        triggeredByLogin: triggeredBy?.login ?? null,
        status: "pending",
      })
      .onConflictDoNothing()
      .returning({ id: table.id }),
  );

  // An automatic retry already re-ran this attempt.
  const recordId = yield* Effect.fromNullishOr(record?.id);
  const error = yield* requestRerun(token, work, relayId);

  const status = Match.value(error).pipe(
    Match.when(Match.null, () => "requested" as const),
    Match.orElse(() => "failed" as const),
  );

  yield* attempt(() => db.update(table).set({ status, error }).where(eq(table.id, recordId)));

  const recorded = rerunRecorded(db, work);

  return yield* Match.value(error).pipe(
    Match.when(Match.null, () => recorded),
    Match.orElse((refused) => answer(`rerun_refused: ${refused}`)),
  );
});

// Several relays in one run: each would need its own re-run, so the job's message says why.
const rerunCompleted = Effect.fnUntraced(function* (env: Env, token: string, work: TakeoverWork) {
  const db = createDb(env.DB);

  const routed = yield* attempt(() =>
    routedRun(db, work.repositoryId, work.runId, work.runAttempt),
  );

  const relayId = routed?.relay.id;

  const rerun = Match.value(relayId).pipe(
    Match.when(Match.undefined, () => answer("no_relay")),
    Match.orElse((id) => rerunRelay(db, token, work, id)),
  );

  return yield* rerun.pipe(Effect.catchTag("NoSuchElementError", () => answer("already_retried")));
});

// Once the run's attempt finishes, re-runs its relay (GitHub re-runs the jobs that need it with it).
const rerun = Effect.fnUntraced(function* (work: TakeoverWork) {
  const env: Env = yield* WorkerEnv;

  const token = yield* attempt(() =>
    workspaceInstallationToken(env, work.workspaceId, work.installationId),
  );

  const status = yield* attempt(() =>
    runAttemptStatus(token, work.repo, work.runId, work.runAttempt),
  );

  const gaveUp = Date.now() - work.queuedAt > RERUN_GIVE_UP_MS;
  const wait = wakeAt(Date.now() + RERUN_POLL_MS).pipe(Effect.map(() => "waiting"));
  const completed = rerunCompleted(env, token, work);

  return yield* Match.value({ status, gaveUp }).pipe(
    Match.when({ status: "completed" }, () => completed),
    Match.when({ gaveUp: true }, () => answer("gave_up")),
    Match.orElse(() => wait),
  );
});

/**
 * Runs one phase of a hosted provider job's takeover (src/routing/provider-takeover.ts) and
 * answers how it went, for the log. Needs the Durable Object's storage and the Worker's bindings.
 */
export const runTakeoverPhase = Effect.fn("takeover.phase")(function* (
  work: TakeoverWork,
  phase: Phase,
) {
  yield* Effect.annotateCurrentSpan({ phase, jobId: work.jobId });

  const checked = takeover(work);
  const reran = rerun(work);

  return yield* Match.value(phase).pipe(
    Match.when("takeover", () => checked),
    Match.orElse(() => reran),
  );
});
