import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import { encodeMessage, PROTOCOL_VERSION } from "@kinhin-relay/machine-protocol";
import { createDb } from "../db/index.ts";
import type { Env } from "../env.ts";
import { installationRunnerScope } from "../github/installations.ts";
import { deleteRunner, runnerOnline } from "../github/runners-api.ts";
import { workspaceInstallationToken } from "../github/workspace-token.ts";
import { log } from "../log.ts";
import { mintMachineRunner } from "../routing/machine-runner.ts";
import type { Route } from "../routing/routing.ts";
import { jobStillQueued, LOST_GRACE_MS } from "../routing/stranded-jobs.ts";
import {
  HOLD_KEY,
  lazyToken,
  placeOn,
  readRunJob,
  SENT_KEY,
  type SentRoute,
} from "../durable-objects/machine-sockets.ts";
import { call } from "./call.ts";
import { forget, forgetAll, store, stored } from "./durable-storage.ts";
import { WorkerEnv } from "./worker-env.ts";

/** The MachineLink object's live socket to its machine, if it has one. */
export class MachineSockets extends Context.Service<
  MachineSockets,
  { readonly online: () => WebSocket | null }
>()("api/MachineSockets") {}

// "wrong_place": the machine reconnected without the place the job was routed to (placeNow).
export type RunResult = "sent" | "already_sent" | "offline" | "wrong_place";

type RouteWork = { readonly route: Route; readonly workspaceId: string };

function mint(env: Env, work: RouteWork) {
  const { route, workspaceId } = work;

  const scope = () => installationRunnerScope(createDb(env.DB), route.installationId, route.repo);

  return call(() => workspaceInstallationToken(env, workspaceId, route.installationId)).pipe(
    Effect.flatMap((token) => call(() => mintMachineRunner(token, route, scope))),
  );
}

// Sends the runner in a `run` message and keeps what was sent, so a job that never reaches the
// runner can go elsewhere.
const sendOn = Effect.fnUntraced(function* (
  socket: WebSocket,
  place: "host" | "vm",
  work: RouteWork,
  minted: Effect.Success<ReturnType<typeof mint>>,
  details: Awaited<ReturnType<typeof readRunJob>>,
) {
  const { route, workspaceId } = work;
  const { jit, scope } = minted;

  const isolated = Match.value(place).pipe(
    Match.when("vm", () => ({ isolated: true })),
    Match.orElse(() => ({})),
  );

  socket.send(
    encodeMessage({
      v: PROTOCOL_VERSION,
      type: "run",
      routeId: route.id,
      jitConfig: jit.encodedJitConfig,
      ...isolated,
      ...Option.getOrElse(
        Option.map(Option.fromNullishOr(details), (job) => ({ job })),
        () => ({}),
      ),
    }),
  );

  const sent: SentRoute = {
    workspaceId,
    jobId: route.jobId,
    sentAt: Date.now(),
    runner: {
      machineId: route.machineId,
      installationId: route.installationId,
      repo: route.repo,
      id: jit.runnerId,
      scope,
    },
  };

  yield* store({ [SENT_KEY + route.id]: sent });

  const result: RunResult = "sent";

  return result;
});

// Mints the runner and sends it. A runner that can't be minted lets a retry of the webhook try
// again. The socket may close while minting, and the runner then expires unused; it may also
// reconnect as something else, and a job routed to a VM is never sent to a machine that would run
// it on itself.
const deliver = Effect.fnUntraced(function* (socket: WebSocket, work: RouteWork) {
  const env: Env = yield* WorkerEnv;
  const sockets = yield* MachineSockets;
  const { route, workspaceId } = work;
  const key = SENT_KEY + route.id;

  yield* store({ [key]: { workspaceId, jobId: route.jobId } });

  const job = readRunJob(env, workspaceId, route);
  const minted = yield* mint(env, work).pipe(Effect.tapError(() => forget(key)));
  const details = yield* Effect.promise(() => job);
  const live = sockets.online() ?? socket;
  const wrongPlace = forget(key).pipe(Effect.map((): RunResult => "wrong_place"));
  const sendTo = (place: "host" | "vm") => sendOn(live, place, work, minted, details);

  return yield* Option.match(Option.fromNullishOr(placeOn(live, route)), {
    onNone: () => wrongPlace,
    onSome: sendTo,
  });
});

/**
 * Hands a claimed route's job to the machine: mints a one-job runner on the route's label, on the
 * job's own repo (src/routing/machine-runner.ts), named after the machine, and sends it in a `run`
 * message. Safe to call again for the same route and job (a redelivered webhook): only the first
 * call mints. "offline" means the machine has no live socket.
 */
export const sendRoute = Effect.fn("machine.send")(function* (work: RouteWork) {
  const sockets = yield* MachineSockets;
  const { route } = work;
  const sent = yield* stored<SentRoute>(SENT_KEY + route.id);
  const again = sent !== undefined && sent.jobId === route.jobId;
  const socket = sockets.online();

  const answer = Match.value({ again, socket }).pipe(
    Match.when({ again: true }, () => Option.some<RunResult>("already_sent")),
    Match.when({ socket: Match.null }, () => Option.some<RunResult>("offline")),
    Match.when(
      ({ socket: live }) => live !== null && placeOn(live, route) === null,
      () => Option.some<RunResult>("wrong_place"),
    ),
    Match.orElse(() => Option.none<RunResult>()),
  );

  const send = () => deliver(socket!, work);

  const answered = (result: RunResult) => Effect.succeed(result);

  return yield* Option.match(answer, { onNone: send, onSome: answered });
});

// Whether a sent job stays where it is: it started, or its runner is still there to take it.
const stays = Effect.fnUntraced(function* (env: Env, sent: SentRoute) {
  const { runner, jobId } = sent;

  function queued(found: NonNullable<SentRoute["runner"]>, id: number) {
    const token = lazyToken(env, sent.workspaceId, found.installationId);

    const online = Match.value(sent.runnerGone === true).pipe(
      Match.when(true, () => Effect.succeed(false)),
      Match.orElse(() => call(async () => runnerOnline(await token(), found.scope, found.id))),
    );

    return call(() => jobStillQueued(createDb(env.DB), token, found.repo, id)).pipe(
      Effect.flatMap((stillQueued) =>
        Match.value(stillQueued).pipe(
          Match.when(false, () => Effect.succeed(true)),
          Match.orElse(() => online),
        ),
      ),
    );
  }

  return yield* Match.value({ runner, jobId }).pipe(
    Match.when({ runner: Match.undefined }, () => Effect.succeed(true)),
    Match.when({ jobId: Match.undefined }, () => Effect.succeed(true)),
    Match.orElse(({ runner: found, jobId: id }) => queued(found!, id!)),
  );
});

/**
 * Sends a job back to its Router when it never reached the runner minted for it: GitHub still has
 * it queued, and the runner is over or not connected to GitHub. The runner is removed first, so a
 * machine that wakes up later can't take the job too; if GitHub won't remove it, it may have just
 * taken the job, and this fails to look again later. A job that started stays.
 */
const recover = Effect.fnUntraced(function* (routeId: string, sent: SentRoute) {
  const env: Env = yield* WorkerEnv;
  const key = SENT_KEY + routeId;
  const kept = yield* stays(env, sent);

  // Kept for a redelivered webhook until the machine says the runner is over.
  const over = Effect.succeed(sent.runnerGone === true);
  const forgetIfOver = forget(key).pipe(Effect.when(over));

  const sendBack = Effect.gen(function* () {
    const runner = sent.runner!;

    const token = yield* call(() =>
      workspaceInstallationToken(env, sent.workspaceId, runner.installationId),
    );

    yield* call(() => deleteRunner(token, runner.scope, runner.id));

    yield* forgetAll([key, HOLD_KEY + routeId]);

    log.warn("machine.job_not_reached_runner", "job never reached its runner", {
      routeId,
      jobId: sent.jobId,
      runnerGone: Boolean(sent.runnerGone),
    });

    yield* call(() =>
      env.ROUTER.getByName(sent.workspaceId).requeueSent(routeId, sent.jobId!, runner.machineId),
    );
  });

  yield* Match.value(kept).pipe(
    Match.when(true, () => forgetIfOver),
    Match.orElse(() => sendBack),
  );
});

/**
 * Checks one sent job now (recover). When GitHub couldn't say, answers when to look again. The
 * check's time is cleared first, so a check that runs meanwhile (another job report) leaves it
 * alone.
 */
export const checkSentRoute = Effect.fn("machine.check_sent")(function* (
  key: string,
  route: SentRoute,
  now: number,
) {
  const routeId = key.slice(SENT_KEY.length);

  yield* store({ [key]: { ...route, checkAt: undefined } });

  function later(message: string) {
    const checkAt = now + LOST_GRACE_MS;

    log.warn("machine.sent_job_not_checked", "sent job not checked", { routeId, error: message });

    return store({ [key]: { ...route, checkAt } }).pipe(Effect.map(() => Option.some(checkAt)));
  }

  return yield* recover(routeId, route).pipe(
    Effect.map(() => Option.none<number>()),
    Effect.catch((failure) => later(failure.message)),
    Effect.map(Option.getOrUndefined),
  );
});
