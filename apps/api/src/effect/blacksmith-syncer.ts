import * as Cause from "effect/Cause";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schedule from "effect/Schedule";
import type { CliRequest, CliResponse } from "@kinhin-relay/blacksmith-cli/protocol";
import { BLACKSMITH_PORT } from "@kinhin-relay/blacksmith-cli/protocol";
import type { Fields } from "@kinhin-relay/log";
import type { Env } from "../env.ts";
import { errorMessage } from "../errors.ts";
import { log } from "../log.ts";

// 1/16 vCPU, 256 MiB: the CLI only waits on Blacksmith's API.
const INSTANCE = "lite";

// How long the container's server gets to come up, and each health check within it.
const BOOT_TIMEOUT_MS = 60_000;
const HEALTH_TIMEOUT_MS = 5_000;

// A usage read with every page of jobs takes well under this. One that doesn't fails like any other
// error, and the next hour tries again.
const RUN_TIMEOUT_MS = 10 * 60_000;

// How long a stop may hold up the answer.
const DESTROY_TIMEOUT_MS = 10_000;

// The caller gives up past boot, run and stop, so one stuck container can't hold the queue batch
// that called it past the 15-minute limit.
const CALL_TIMEOUT_MS = BOOT_TIMEOUT_MS + RUN_TIMEOUT_MS + 60_000;

type Container = NonNullable<DurableObjectState["container"]>;

/** A call to the container, or the container itself, that didn't answer in time. */
class Unanswered extends Data.TaggedError("Unanswered")<{ readonly message: string }> {}

/**
 * Runs `work` with a signal that aborts when it takes longer than `ms`, failing with what didn't
 * answer. Effect's timer is cleared when the work ends, so it doesn't keep the Durable Object up.
 */
function timed<A>(ms: number, what: string, work: (signal: AbortSignal) => Promise<A>) {
  const message = `${what} didn't answer within ${Math.round(ms / 1000)}s`;
  const tooLate = Effect.fail(new Unanswered({ message }));

  return Effect.tryPromise({ try: work, catch: (error) => error }).pipe(
    Effect.timeoutOrElse({ duration: ms, orElse: () => tooLate }),
  );
}

async function healthy(port: Fetcher, signal: AbortSignal) {
  const response = await port.fetch("http://blacksmith/health", { signal });

  await response.body?.cancel();

  return response.ok;
}

// Asks the container's server for its health every half second until it answers, for up to a
// minute.
function waitForHealth(port: Fetcher) {
  const checked = timed(HEALTH_TIMEOUT_MS, "the health check", (signal) => healthy(port, signal));
  const notStarted = Effect.fail(new Unanswered({ message: "the container didn't start" }));

  return checked.pipe(
    Effect.filterOrFail((ok) => ok),
    Effect.retry(Schedule.spaced("500 millis")),
    Effect.timeoutOrElse({ duration: BOOT_TIMEOUT_MS, orElse: () => notStarted }),
  );
}

async function postRun(port: Fetcher, request: CliRequest, signal: AbortSignal) {
  const response = await port.fetch("http://blacksmith/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
    signal,
  });

  // SAFETY: the container's server (packages/blacksmith-cli) answers every run with a CliResponse.
  return (await response.json()) as CliResponse;
}

// Never the token: only what ran, for whom, and how it went.
function logRun(request: CliRequest, startedAt: number, fields: Fields) {
  const write = Match.value(fields.reason).pipe(
    Match.when(Match.undefined, () => log.info),
    Match.orElse(() => log.warn),
  );

  write("provider.blacksmith_cli_run", "blacksmith cli run", {
    kind: request.kind,
    organization: request.organization,
    durationMs: Date.now() - startedAt,
    ...fields,
  });
}

function outcome(body: CliResponse): Fields {
  return Match.value(body).pipe(
    Match.when({ ok: false }, (failed) => ({ reason: failed.reason })),
    Match.orElse(() => ({})),
  );
}

function failed(request: CliRequest, startedAt: number, message: string): CliResponse {
  logRun(request, startedAt, { reason: "error", error: message });

  return { ok: false, reason: "error", message: `the Blacksmith container failed: ${message}` };
}

function startContainer(container: Container) {
  return Effect.try(() =>
    container.start({
      image: container.images.blacksmith,
      instance: INSTANCE,
      enableInternet: true,
    }),
  );
}

// Starts the container unless it's up, waits for its server, and runs the CLI in it. The container
// stops after each run, whatever happened.
const runInContainer = Effect.fnUntraced(function* (container: Container, request: CliRequest) {
  const startedAt = Date.now();
  const stopped = Effect.succeed(!container.running);

  yield* startContainer(container).pipe(Effect.when(stopped));

  const port = container.getTcpPort(BLACKSMITH_PORT);

  yield* waitForHealth(port);

  const body = yield* timed(RUN_TIMEOUT_MS, "the CLI", (signal) => postRun(port, request, signal));

  logRun(request, startedAt, outcome(body));

  return body;
});

function stop(container: Container) {
  const destroy = timed(DESTROY_TIMEOUT_MS, "stopping the container", () => container.destroy());
  const running = Effect.succeed(container.running);

  return destroy.pipe(Effect.ignore, Effect.when(running));
}

/**
 * Runs Blacksmith's CLI in the Durable Object's container: a check of the token, or the hourly
 * usage read. Never fails: a failure is the answer, with its message.
 */
export const runBlacksmithCli = Effect.fn("blacksmith.run")(function* (
  container: Container | undefined,
  request: CliRequest,
) {
  const startedAt = Date.now();

  const unconfigured: CliResponse = {
    ok: false,
    reason: "error",
    message: "no container is configured",
  };

  function run(present: Container) {
    const answerFailure = (cause: Cause.Cause<unknown>) =>
      Effect.succeed(errorMessage(Cause.squash(cause))).pipe(
        Effect.map((message) => failed(request, startedAt, message)),
      );

    const stopping = Effect.suspend(() => stop(present));

    return runInContainer(present, request).pipe(
      Effect.catchCause(answerFailure),
      Effect.ensuring(stopping),
    );
  }

  return yield* Match.value(container).pipe(
    Match.when(Match.undefined, () => Effect.succeed(unconfigured)),
    Match.orElse(run),
  );
});

/** Runs the Blacksmith CLI for a workspace; undefined where the binding isn't set up (tests). */
export function blacksmithSyncer(env: Env, workspaceId: string) {
  const namespace = env.BLACKSMITH_SYNCER;

  const call = (request: CliRequest) =>
    Effect.runPromise(
      timed(CALL_TIMEOUT_MS, "the Blacksmith container", () =>
        namespace!.get(namespace!.idFromName(workspaceId)).run(request),
      ),
    );

  return Match.value(namespace).pipe(
    Match.when(Match.undefined, () => undefined),
    Match.orElse(() => call),
  );
}
