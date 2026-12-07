import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { createDb, type Db } from "../db/index.ts";
import type { Env } from "../env.ts";
import { appInstallationToken } from "../github/github-app.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { deleteRunner, type RunnerScope } from "../github/runners-api.ts";
import { log } from "../log.ts";
import { mintRepoFirst } from "../routing/repo-runner.ts";
import { routeLabel } from "../routing/routing.ts";
import {
  decodeJitConfig,
  latestRunnerVersion,
  RunnerClient,
  waitForJob,
  type JobRequest,
} from "../routing/runner-protocol.ts";
import {
  jobStillQueued,
  STRANDED_MESSAGES,
  strandedRunnerName,
  type StrandedReason,
} from "../routing/stranded-jobs.ts";
import { WorkerEnv } from "./worker-env.ts";

export interface StrandedWork {
  routeId: string;
  jobId: number;
  installationId: number;
  repo: string;
  reason: StrandedReason;
}

/** How a stranded job's ending went, as logged. */
export type StrandedResult = "not_queued" | "no_job" | "ended";

// How long the runner waits for GitHub to offer it the job.
const WAIT_FOR_JOB_MS = 2 * 60_000;

const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise(run);

function logCleanup(step: string, work: StrandedWork) {
  return (cause: Cause.Cause<unknown>) =>
    Effect.succeed(Cause.squash(cause)).pipe(
      Effect.map((error) =>
        log.warn("stranded.cleanup_failed", "stranded cleanup failed", {
          step,
          routeId: work.routeId,
          error,
        }),
      ),
    );
}

type Runner = {
  readonly client: RunnerClient;
  readonly token: string;
  readonly scope: RunnerScope;
  readonly runnerId: number;
  readonly work: StrandedWork;
};

// GitHub removes a JIT runner once its job is done; until then, this one is ours to remove. A
// runner left registered could take a job nobody answers, so removing it gets a second try.
function cleanUp(runner: Runner, claimed: Ref.Ref<boolean>) {
  const { client, token, scope, runnerId, work } = runner;

  const closeSession = attempt(() => client.closeSession()).pipe(
    Effect.catchCause(logCleanup("close session", work)),
  );

  const removeRunner = attempt(() => deleteRunner(token, scope, runnerId)).pipe(
    Effect.retry({ times: 1 }),
    Effect.catchCause(logCleanup("delete runner", work)),
  );

  const unclaimed = Ref.get(claimed).pipe(Effect.map((done) => !done));

  const removeUnclaimed = removeRunner.pipe(Effect.when(unclaimed));

  return closeSession.pipe(Effect.andThen(removeUnclaimed));
}

// Claims the job GitHub offered and fails it with the reason the route is stranded.
function claimAndFail(runner: Runner, claimed: Ref.Ref<boolean>, request: JobRequest) {
  const { client, work } = runner;

  return Effect.gen(function* () {
    const job = yield* attempt(() => client.claim(request));

    yield* Ref.set(claimed, true);

    yield* attempt(() => client.complete(job, "failed", { error: STRANDED_MESSAGES[work.reason] }));

    return "ended" as const;
  });
}

function actAsRunner(runner: Runner, claimed: Ref.Ref<boolean>) {
  const { client } = runner;

  const answer = (request: JobRequest | null) =>
    Option.fromNullishOr(request).pipe(
      Option.match({
        onNone: () => Effect.succeed("no_job" as const),
        onSome: (offered) => claimAndFail(runner, claimed, offered),
      }),
    );

  return attempt(() => client.openSession()).pipe(
    Effect.andThen(attempt(() => waitForJob(client, WAIT_FOR_JOB_MS))),
    Effect.flatMap(answer),
  );
}

// Registers a one-job runner on the route's label (on the repository, else the org), takes the
// job and fails it, then cleans up whatever is left.
const endAsRunner = Effect.fnUntraced(function* (db: Db, token: string, work: StrandedWork) {
  const mint = attempt(() =>
    mintRepoFirst(
      token,
      work.repo,
      { name: strandedRunnerName(work.routeId), labels: [routeLabel(work.routeId)] },
      {
        fallbackScope: () => installationRunnerScope(db, work.installationId, work.repo),
        log: { msg: "kinhin-relay stranded runner registered on the org", ...work },
      },
    ),
  );

  const version = attempt(() => latestRunnerVersion({ db }));
  const [{ jit, scope }, runnerVersion] = yield* Effect.all([mint, version], { concurrency: 2 });
  const client = new RunnerClient(decodeJitConfig(jit.encodedJitConfig), runnerVersion);
  const runner = { client, token, scope, runnerId: jit.runnerId, work };
  const claimed = yield* Ref.make(false);

  return yield* actAsRunner(runner, claimed).pipe(Effect.ensuring(cleanUp(runner, claimed)));
});

/**
 * Ends a job no machine can take (src/routing/stranded-jobs.ts): acts as a one-job runner on the
 * route's label, claims the job and fails it with the reason, so the run finishes now instead of
 * sitting queued for 24 hours, and automatic retries can pick again.
 */
export const endStrandedJob = Effect.fn("stranded.end")(function* (work: StrandedWork) {
  const env: Env = yield* WorkerEnv;
  const db = createDb(env.DB);
  const token = yield* attempt(() => appInstallationToken(env, work.installationId));
  const queued = yield* attempt(() => jobStillQueued(db, async () => token, work.repo, work.jobId));
  const ending = endAsRunner(db, token, work);
  const notQueued = Effect.succeed<StrandedResult>("not_queued");

  return yield* Match.value(queued).pipe(
    Match.when(true, () => ending),
    Match.orElse(() => notQueued),
  );
});
