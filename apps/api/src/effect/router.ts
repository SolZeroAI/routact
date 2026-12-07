import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { GitHubRateLimitError } from "../github/github-api.ts";
import { installationTokenWithExpiry } from "../github/github-app.ts";
import type { RunnerScope } from "../github/runners-api.ts";
import type { SharedTokenAnswer } from "../github/workspace-token.ts";
import { scopeKey } from "../github/github-runners.ts";
import { setJobMachine } from "../ingest/jobs.ts";
import { log as baseLog, logDispatch } from "../log.ts";
import { ROUTE_KEY, type StoredRoute, type WaitingJob } from "../durable-objects/router-line.ts";
import type { RunnerList } from "../durable-objects/router.ts";
import { call, type CallFailed } from "./call.ts";
import { stored } from "./durable-storage.ts";
import { WorkerEnv } from "./worker-env.ts";

/** What the Router object lends its Effect work: its logger, its runner lists and its line. */
export class RouterHost extends Context.Service<
  RouterHost,
  {
    readonly log: ReturnType<typeof baseLog.with>;
    readonly runnerList: (
      maxAge: number,
      installationId: number,
      scope: RunnerScope,
    ) => Promise<RunnerList>;
    readonly backInLine: (route: StoredRoute, entry: WaitingJob) => Promise<void>;
  }
>()("api/RouterHost") {}

type RateLimited = CallFailed & { readonly error: GitHubRateLimitError };

function rateLimited(failed: CallFailed): failed is RateLimited {
  return failed.error instanceof GitHubRateLimitError;
}

function limitAnswer(failed: RateLimited): SharedTokenAnswer {
  const { retryAfter, message } = failed.error;

  return { rateLimited: true, retryAfter, message };
}

/**
 * The installation's GitHub token with when it expires. A refusal for the App's token limit comes
 * back as an answer, since an error's class doesn't survive the call; other failures fail.
 */
export const installationTokenAnswer = Effect.fn("router.installation_token")(function* (
  installationId: number,
) {
  const env: Env = yield* WorkerEnv;

  function answered({ token, expiresAt }: { token: string; expiresAt: number }): SharedTokenAnswer {
    return { token, expiresAt };
  }

  const limited = (failed: RateLimited) => Effect.succeed(limitAnswer(failed));

  return yield* call(() => installationTokenWithExpiry(env, installationId)).pipe(
    Effect.map(answered),
    Effect.catchIf(rateLimited, limited),
  );
});

/** An org's or repo's runner list no older than `maxAge`, or none when GitHub can't be asked. */
export const githubRunnerList = Effect.fn("router.github_runners")(function* (
  installationId: number,
  scope: RunnerScope,
  maxAge: number,
) {
  const host = yield* RouterHost;

  function unavailable(failed: CallFailed) {
    host.log.warn("github.runners_unavailable", "github runners unavailable", {
      installationId,
      scope: scopeKey(scope),
      error: failed.error,
    });

    return Option.none<RunnerList>();
  }

  const warned = (failed: CallFailed) => Effect.succeed(failed).pipe(Effect.map(unavailable));

  return yield* call(() => host.runnerList(maxAge, installationId, scope)).pipe(
    Effect.map(Option.some),
    Effect.catch(warned),
  );
});

type ClaimedRoute = StoredRoute & { readonly jobId: number };

function claimed(route: StoredRoute): route is ClaimedRoute {
  return route.jobId !== undefined;
}

// Sends the route's job to its machine. False when sending failed or the machine went offline:
// the job goes back in line, in its old place.
const dispatch = Effect.fnUntraced(function* (entry: WaitingJob, route: ClaimedRoute) {
  const env: Env = yield* WorkerEnv;
  const host = yield* RouterHost;
  const { workspaceId } = entry.job;

  const fields = {
    source: "waiting_line" as const,
    routeId: route.id,
    machineId: route.machineId,
    workspaceId,
    jobId: route.jobId,
  };

  const startedAt = Date.now();

  function delivered(result: "sent" | "already_sent" | "offline" | "wrong_place") {
    const now = Date.now();

    logDispatch({ ...fields, result, sendMs: now - startedAt, waitMs: now - entry.queuedAt });

    return result !== "offline";
  }

  function failed(error: CallFailed) {
    logDispatch({
      ...fields,
      result: "error",
      error: error.error,
      waitMs: Date.now() - entry.queuedAt,
    });

    return false;
  }

  const machine = env.MACHINE_LINK.getByName(route.machineId);

  const sent = yield* call(() =>
    setJobMachine(createDb(env.DB), route.jobId, route.machineId),
  ).pipe(
    Effect.flatMap(() => call(async () => machine.run({ route, workspaceId }))),
    Effect.map(delivered),
    Effect.catch((error) => Effect.succeed(error).pipe(Effect.map(failed))),
  );

  const back = call(() => host.backInLine(route, entry)).pipe(Effect.map(() => false));

  return yield* Match.value(sent).pipe(
    Match.when(true, () => Effect.succeed(true)),
    Match.orElse(() => back),
  );
});

/**
 * Sends a waiting job its machine took to that machine, once its `queued` webhook has said which
 * job it is (before that, the route waits for claim like any other).
 */
export const handOff = Effect.fn("router.hand_off")(function* (entry: WaitingJob) {
  const route = yield* stored<StoredRoute>(ROUTE_KEY + entry.id);
  const found = Option.fromNullishOr(route).pipe(Option.filter(claimed));

  return yield* Option.match(found, {
    onNone: () => Effect.succeed(true),
    onSome: (claim) => dispatch(entry, claim),
  });
});
