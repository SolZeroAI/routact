import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type { Db } from "../db/index.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { deleteRunner, type RunnerScope } from "../github/runners-api.ts";
import type { Fields } from "@kinhin-relay/log";
import { log, type ApiEvent } from "../log.ts";
import { mintRepoFirst } from "../routing/repo-runner.ts";
import {
  type ClaimedJob,
  decodeJitConfig,
  latestRunnerVersion,
  RunnerClient,
  waitForJob,
  type JobRequest,
} from "../routing/runner-protocol.ts";

/** A one-job runner to register: on the repository first, else on its org. */
export interface OneJobRunner {
  readonly db: Db;
  readonly token: string;
  readonly installationId: number;
  readonly repo: string;
  readonly name: string;
  readonly labels: string[];
  /** How long to wait for GitHub to offer the runner a job. */
  readonly waitMs: number;
  /** The log event for a failed cleanup step (`stranded.cleanup_failed`). */
  readonly cleanupEvent: ApiEvent;
  /** The fields logged with the org fallback (`msg` included) and with a failed cleanup step. */
  readonly logFields: { msg: string } & Fields;
}

/** How to fail the job GitHub offered, and what to report for it. */
export interface Ending<Result> {
  readonly error: string;
  readonly result: Result;
}

// Through an async function, so a call that hands back a plain value (a stubbed RPC method) still
// settles as a promise.
const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise(async () => run());

type Registered = {
  readonly client: RunnerClient;
  readonly scope: RunnerScope;
  readonly runnerId: number;
};

function logCleanup(spec: OneJobRunner, step: string) {
  const { msg: _msg, ...fields } = spec.logFields;

  return (cause: Cause.Cause<unknown>) =>
    Effect.succeed(Cause.squash(cause)).pipe(
      Effect.map((error) =>
        log.warn(spec.cleanupEvent, "one-job runner cleanup failed", { step, ...fields, error }),
      ),
    );
}

// GitHub removes a JIT runner once its job is done; until then, this one is ours to remove. A
// runner left registered could take a job nobody answers, so removing it gets a second try.
function cleanUp(spec: OneJobRunner, registered: Registered, claimed: Ref.Ref<boolean>) {
  const { client, scope, runnerId } = registered;

  const closeSession = attempt(() => client.closeSession()).pipe(
    Effect.catchCause(logCleanup(spec, "close session")),
  );

  const removeRunner = attempt(() => deleteRunner(spec.token, scope, runnerId)).pipe(
    Effect.retry({ times: 1 }),
    Effect.catchCause(logCleanup(spec, "delete runner")),
  );

  const unclaimed = Ref.get(claimed).pipe(Effect.map((done) => !done));
  const removeUnclaimed = removeRunner.pipe(Effect.when(unclaimed));

  return closeSession.pipe(Effect.andThen(removeUnclaimed));
}

function claimAndEnd<Result>(
  registered: Registered,
  claimed: Ref.Ref<boolean>,
  request: JobRequest,
  ending: (job: ClaimedJob) => Ending<Result>,
) {
  const { client } = registered;

  return Effect.gen(function* () {
    const job = yield* attempt(() => client.claim(request));

    yield* Ref.set(claimed, true);

    const { error, result } = ending(job);

    yield* attempt(() => client.complete(job, "failed", { error }));

    return result;
  });
}

function takeOffered<Result>(
  registered: Registered,
  claimed: Ref.Ref<boolean>,
  waitMs: number,
  ending: (job: ClaimedJob) => Ending<Result>,
) {
  const { client } = registered;

  const take = (request: JobRequest) => claimAndEnd(registered, claimed, request, ending);
  const noJob = () => Effect.succeed("no_job" as const);

  return attempt(() => client.openSession()).pipe(
    Effect.andThen(attempt(() => waitForJob(client, waitMs))),
    Effect.flatMap((request) => Effect.fromNullishOr(request)),
    Effect.flatMap(take),
    Effect.catchTag("NoSuchElementError", noJob),
  );
}

/**
 * Registers a one-job runner, takes the job GitHub offers it and fails it as `ending` says, then
 * closes the session and removes the runner unless the claim already used it up. `no_job` when
 * GitHub offered nothing in time.
 */
export function endOfferedJob<Result>(
  spec: OneJobRunner,
  ending: (job: ClaimedJob) => Ending<Result>,
) {
  const { db, token, repo, installationId } = spec;

  const mint = attempt(() =>
    mintRepoFirst(
      token,
      repo,
      { name: spec.name, labels: spec.labels },
      {
        fallbackScope: () => installationRunnerScope(db, installationId, repo),
        log: spec.logFields,
      },
    ),
  );

  const version = attempt(() => latestRunnerVersion({ db }));

  return Effect.gen(function* () {
    const [{ jit, scope }, runnerVersion] = yield* Effect.all([mint, version], { concurrency: 2 });
    const client = new RunnerClient(decodeJitConfig(jit.encodedJitConfig), runnerVersion);
    const registered = { client, scope, runnerId: jit.runnerId };
    const claimed = yield* Ref.make(false);
    const done = cleanUp(spec, registered, claimed);

    return yield* takeOffered(registered, claimed, spec.waitMs, ending).pipe(Effect.ensuring(done));
  });
}
