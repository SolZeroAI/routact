import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import type { Fields } from "@kinhin-relay/log";
import { createDb } from "../db/index.ts";
import { isOverloaded } from "../db/retry.ts";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { workspaceInstallationToken } from "../github/workspace-token.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { deleteRunner, type RunnerScope } from "../github/runners-api.ts";
import { startedJobStatus } from "../ingest/jobs.ts";
import { log } from "../log.ts";
import { KINHIN_RELAY_LABEL } from "../routing/labels.ts";
import {
  answerClaimedJob,
  logCleanupError,
  PickBlocked,
  pickJobStatus,
  refuseBlockedFallback,
  queuedFor,
  reportBlocked,
  type PickStage,
  type PickWork,
} from "../routing/pick.ts";
import {
  afterAttempt,
  MAX_ATTEMPTS,
  MAX_TRANSIENT_RETRIES,
  pickRunnerName,
  RECHECK_AFTER_MS,
  transientRetryDelayMs,
  WAIT_FOR_JOB_MS,
} from "../routing/pick-attempts.ts";
import { mintRepoFirst } from "../routing/repo-runner.ts";
import {
  decodeJitConfig,
  latestRunnerVersion,
  RunnerClient,
  waitForJob,
  type ClaimedJob,
  type JobRequest,
} from "../routing/runner-protocol.ts";
import { annotate } from "../tracing.ts";
import { isTransient } from "../transient.ts";
import { store, wakeAt } from "./durable-storage.ts";
import { WorkerEnv } from "./worker-env.ts";

/** The PickRunner object's waitUntil, for work that may finish after the pick (the route check). */
export class PickHost extends Context.Service<
  PickHost,
  { readonly waitUntil: (promise: Promise<unknown>) => void }
>()("api/PickHost") {}

/** A pick that failed at `stage`, with what the step rejected with. */
class PickFailed extends Data.TaggedError("PickFailed")<{
  readonly stage: PickStage;
  readonly message: string;
  readonly error: unknown;
}> {}

/** The step a pick is on, for the error it fails with. */
function at(stage: PickStage) {
  return <A>(run: () => Promise<A>) =>
    Effect.tryPromise({
      try: async () => run(),
      catch: (error) => new PickFailed({ stage, message: errorMessage(error), error }),
    });
}

/** What the runner holds that needs cleaning up: its session, and its registration on GitHub. */
interface Held {
  token?: string;
  scope?: RunnerScope;
  runnerId?: number;
  client?: RunnerClient;
}

/** How a pick ended: with an outcome to log and act on, or stopped with nothing more to do. */
type Ending = { readonly done: false; readonly outcome: Fields } | { readonly done: true };

const stopped: Ending = { done: true };

// A runner left registered shows as idle on GitHub, and GitHub can hand it a job nobody will take.
// Try twice; the sweep removes any that are still left.
function cleanUp(work: PickWork, held: Held) {
  const close = at("session")(async () => held.client?.closeSession()).pipe(
    Effect.catch((failure) =>
      Effect.succeed(logCleanupError("close session", work, failure.error)),
    ),
  );

  const registered = Option.all({
    token: Option.fromNullishOr(held.token),
    scope: Option.fromNullishOr(held.scope),
    runnerId: Option.fromNullishOr(held.runnerId),
  });

  const remove = ({
    token,
    scope,
    runnerId,
  }: {
    token: string;
    scope: RunnerScope;
    runnerId: number;
  }) =>
    at("register")(() => deleteRunner(token, scope, runnerId)).pipe(
      Effect.retry({ times: 1 }),
      Effect.catch((failure) =>
        Effect.succeed(logCleanupError("delete runner", work, failure.error)),
      ),
    );

  const removal = Effect.transposeOption(Option.map(registered, remove));

  const thenRemove = Effect.suspend(() => removal);

  return close.pipe(Effect.andThen(thenRemove));
}

// Nothing will come for a job its org's Default runner group keeps from the runner: use up its
// attempts so the sweep doesn't rescue it, and say why where people look.
const blocked = Effect.fnUntraced(function* (
  env: Env,
  token: string,
  work: PickWork,
  attempt: number,
  reason: string,
) {
  yield* store({ attempt: MAX_ATTEMPTS });

  log.warn("pick.blocked", "pick blocked", { jobId: work.jobId, repo: work.repo, attempt, reason });

  yield* at("register")(() => reportBlocked(env, token, work, reason));

  return null;
});

// The runner registers on the job's own repo, so no org runner group can keep the job from it, and
// it can't take another repo's relay job. When GitHub refuses the repo, it falls back to the org's
// Default group. A runner GitHub will never hand this job to would wait 4 minutes for nothing, so
// before that fallback the first runner checks the group allows the repo, and says why when it
// doesn't.
function register(
  env: Env,
  token: string,
  scope: RunnerScope,
  work: PickWork,
  attempt: number,
  retries: number,
) {
  const beforeFallback = () => refuseBlockedFallback(env, token, work, attempt);

  const minted = at("register")(() =>
    mintRepoFirst(
      token,
      work.repo,
      { name: pickRunnerName(work.jobId, attempt + retries), labels: [KINHIN_RELAY_LABEL] },
      {
        fallbackScope: async () => scope,
        log: {
          msg: "kinhin-relay pick runner registered on the org",
          jobId: work.jobId,
          installationId: work.installationId,
          attempt,
        },
        beforeFallback,
      },
    ),
  );

  const isBlocked = (failure: PickFailed) => failure.error instanceof PickBlocked;

  return minted.pipe(
    Effect.catchIf(isBlocked, (failure) => blocked(env, token, work, attempt, failure.message)),
  );
}

const claimOffered = (client: RunnerClient) => (request: JobRequest | null) =>
  Effect.transposeOption(
    Option.fromNullishOr(request).pipe(
      Option.map((offered) => at("claim")(() => client.claim(offered))),
    ),
  );

// Answers the job the runner claimed, or reports that none came.
const answer = Effect.fnUntraced(function* (
  env: Env,
  work: PickWork,
  token: string,
  client: RunnerClient,
  held: Held,
  labels: string[],
  job: ClaimedJob,
) {
  const { waitUntil } = yield* PickHost;

  const outcome = yield* at("answer")(() =>
    answerClaimedJob(env, waitUntil, work, token, client, job),
  );

  // GitHub removes a JIT runner once its job is done.
  Object.assign(held, { runnerId: undefined });

  return { ...outcome, claimedJob: job.message.jobDisplayName, runnerLabels: labels };
});

// A replacement runner first makes sure its job still needs one.
function stillNeeded(env: Env, token: string, work: PickWork, replacement: boolean) {
  const status = at("status")(() => pickJobStatus(env, token, work)).pipe(
    Effect.map((found) => found === "queued"),
  );

  return Match.value(replacement).pipe(
    Match.when(true, () => status),
    Match.orElse(() => Effect.succeed(true)),
  );
}

const runOnce = Effect.fnUntraced(function* (
  work: PickWork,
  attempt: number,
  retries: number,
  held: Held,
) {
  const env: Env = yield* WorkerEnv;
  const startedAt = Date.now();

  const [token, scope] = yield* Effect.all(
    [
      at("token")(() => workspaceInstallationToken(env, work.workspaceId, work.installationId)),
      at("token")(() => installationRunnerScope(createDb(env.DB), work.installationId, work.repo)),
    ],
    { concurrency: 2 },
  );

  Object.assign(held, { token, scope });

  const needed = yield* stillNeeded(env, token, work, attempt + retries > 1);

  const notNeeded = Effect.succeed(stopped).pipe(
    Effect.tap(() =>
      Effect.succeed(
        log.info("pick.finished", "pick finished", {
          result: "not_needed",
          durationMs: Date.now() - startedAt,
          ...queuedFor(work),
        }),
      ),
    ),
  );

  const pick = Effect.gen(function* () {
    const minted = yield* register(env, token, scope, work, attempt, retries);

    return yield* Option.match(Option.fromNullishOr(minted), {
      onNone: () => Effect.succeed(stopped),
      onSome: ({ jit, scope: registeredOn }) => takeJob(env, work, token, held, jit, registeredOn),
    });
  });

  return yield* Match.value(needed).pipe(
    Match.when(false, () => notNeeded),
    Match.orElse(() => pick),
  );
});

const takeJob = Effect.fnUntraced(function* (
  env: Env,
  work: PickWork,
  token: string,
  held: Held,
  jit: { runnerId: number; encodedJitConfig: string; labels?: string[] },
  scope: RunnerScope,
) {
  Object.assign(held, { scope, runnerId: jit.runnerId });

  const version = yield* at("runner_version")(() => latestRunnerVersion({ db: createDb(env.DB) }));
  const client = new RunnerClient(decodeJitConfig(jit.encodedJitConfig), version);

  Object.assign(held, { client });

  yield* at("session")(() => client.openSession());

  const request = yield* at("wait")(() => waitForJob(client, WAIT_FOR_JOB_MS));
  const job = yield* claimOffered(client)(request);

  const answered = (claimed: ClaimedJob) =>
    answer(env, work, token, client, held, jit.labels ?? [], claimed);

  const outcome = yield* Option.match(job, {
    onNone: () => Effect.succeed<Fields>({ result: "no-job" }),
    onSome: answered,
  });

  return { done: false, outcome } satisfies Ending;
});

function errorOutcome(failure: PickFailed): Ending {
  return {
    done: false,
    outcome: {
      result: "error",
      stage: failure.stage,
      error: failure.message,
      // D1 shedding load for a few seconds; the sweep picks up a job left waiting.
      ...(isOverloaded(failure.error) && { d1Overloaded: true }),
      ...(isTransient(failure.error) && { transient: true }),
    },
  };
}

// GitHub failed (a 5xx, during an incident) before a runner could wait for the job: try again with
// backoff, on the same attempt. The next runner checks the job still needs one first.
function retryTransient(work: PickWork, attempt: number, retries: number) {
  return store({ work, attempt, transientRetries: retries }).pipe(
    Effect.andThen(wakeAt(Date.now() + transientRetryDelayMs(retries))),
    Effect.map(() => "retry" as const),
  );
}

// The runner may have taken another job, or none: if its own job is still queued, nothing else will
// come for it, so start a replacement. Usually the job's own webhook has already said it started.
// When it hasn't, the replacement starts after RECHECK_AFTER_MS and checks again first, by which
// time the webhook has usually arrived, so GitHub is rarely asked.
const rearmIfQueued = Effect.fnUntraced(function* (work: PickWork, attempt: number, token: string) {
  const env: Env = yield* WorkerEnv;
  const last = attempt >= MAX_ATTEMPTS;

  // After the last attempt nothing checks again, so GitHub decides whether to give up.
  const lookup = Match.value(last).pipe(
    Match.when(true, () => () => pickJobStatus(env, token, work)),
    Match.orElse(() => () => startedJobStatus(createDb(env.DB), work.jobId)),
  );

  const status = yield* at("status")(lookup).pipe(
    Effect.map(Option.some),
    Effect.catch((failure) =>
      Effect.succeed(Option.none()).pipe(
        Effect.tap(() => Effect.succeed(logCleanupError("check job status", work, failure.error))),
      ),
    ),
  );

  // Null before the last attempt: no webhook has said it started yet.
  const next = Option.map(status, (found) =>
    Match.value(found === null && !last).pipe(
      Match.when(true, () => "rearm" as const),
      Match.orElse(() => afterAttempt(found, attempt)),
    ),
  );

  const gaveUp = Effect.succeed("give_up" as const).pipe(
    Effect.tap(() =>
      Effect.succeed(
        log.warn("pick.gave_up", "pick gave up", {
          jobId: work.jobId,
          repo: work.repo,
          attempt,
          ...queuedFor(work),
        }),
      ),
    ),
  );

  const rearm = store({ work, attempt: attempt + 1 }).pipe(
    Effect.andThen(wakeAt(Date.now() + RECHECK_AFTER_MS)),
    Effect.map(() => "rearm" as const),
  );

  const follow = (found: "rearm" | "done" | "give_up") =>
    Match.value(found).pipe(
      Match.when("done", () => Effect.succeed("done" as const)),
      Match.when("give_up", () => gaveUp),
      Match.orElse(() => rearm),
    );

  return yield* Effect.transposeOption(Option.map(next, follow));
});

function rearmIfStillQueued(work: PickWork, attempt: number, token: string) {
  return rearmIfQueued(work, attempt, token).pipe(Effect.map(Option.getOrUndefined));
}

/**
 * Runs one pick runner for a relay job: registers a JIT runner on the `kinhin-relay` label, claims
 * a job and answers it, then cleans up and decides what follows (a retry, a replacement runner, or
 * nothing). `retries` counts the earlier runners that failed on GitHub's side: they don't use up
 * `attempt`.
 */
export const runPick = Effect.fn("pick.run")(function* (
  work: PickWork,
  attempt: number,
  retries: number,
) {
  const startedAt = Date.now();
  const held: Held = {};

  const cleanup = Effect.suspend(() => cleanUp(work, held));

  const ending = yield* runOnce(work, attempt, retries, held).pipe(
    Effect.catch((failure) => Effect.succeed(errorOutcome(failure))),
    Effect.ensuring(cleanup),
  );

  const finish = (outcome: Fields) => logPick(work, attempt, retries, held, outcome, startedAt);

  const outcome = Match.value(ending).pipe(
    Match.when({ done: false }, (ended) => Option.some(ended.outcome)),
    Match.orElse(() => Option.none<Fields>()),
  );

  yield* Effect.transposeOption(Option.map(outcome, finish));
});

// The pick's wide event: one per pick runner, with how it ended and whether a replacement runner
// follows (`next`). An error is only an error once nothing follows it. A replacement runner
// (`rearm`) tries the job again and a finished job (`done`) needs nothing more; after a transient
// failure (GitHub 5xx, D1 overloaded) the sweep picks up a job left waiting. Those are warnings.
// Giving up on the job is the error.
const logPick = Effect.fnUntraced(function* (
  work: PickWork,
  attempt: number,
  retries: number,
  held: Held,
  outcome: Fields,
  startedAt: number,
) {
  annotate({
    "kinhin-relay.pick.result": String(outcome.result),
    "kinhin-relay.runner": Match.value(outcome.runner).pipe(
      Match.when(Match.string, (runner) => runner),
      Match.orElse(() => undefined),
    ),
  });

  const transient = outcome.transient === true;

  const next = yield* Match.value({
    retry: transient && retries < MAX_TRANSIENT_RETRIES,
    token: held.token,
  }).pipe(
    Match.when({ retry: true }, () => retryTransient(work, attempt, retries + 1)),
    Match.when({ token: Match.string }, ({ token }) => rearmIfStillQueued(work, attempt, token)),
    Match.orElse(() => Effect.succeed(undefined)),
  );

  const recovers =
    next === "rearm" || next === "retry" || next === "done" || (next !== "give_up" && transient);

  const write = Match.value({ error: outcome.result === "error", recovers }).pipe(
    Match.when({ error: false }, () => log.info),
    Match.when({ recovers: true }, () => log.warn),
    Match.orElse(() => log.error),
  );

  write("pick.finished", "pick finished", {
    ...outcome,
    next,
    durationMs: Date.now() - startedAt,
    ...queuedFor(work),
  });
});
