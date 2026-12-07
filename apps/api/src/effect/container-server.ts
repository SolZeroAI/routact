import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { errorMessage } from "../errors.ts";
import { CallFailed, call } from "./call.ts";

/** A call to a container, or the container itself, that didn't answer in time. */
export class Unanswered extends Data.TaggedError("Unanswered")<{ readonly message: string }> {}

/**
 * Runs `work` with a signal that aborts when it takes longer than `ms`, failing with what didn't
 * answer. Effect's timer is cleared when the work ends, so it doesn't keep a Durable Object up.
 */
export function timed<A>(ms: number, what: string, work: (signal: AbortSignal) => Promise<A>) {
  const message = `${what} didn't answer within ${Math.round(ms / 1000)}s`;
  const tooLate = Effect.fail(new Unanswered({ message }));

  const run = Effect.tryPromise({
    try: work,
    catch: (error) => new CallFailed({ message: errorMessage(error), error }),
  });

  return run.pipe(Effect.timeoutOrElse({ duration: ms, orElse: () => tooLate }));
}

/**
 * Asks a container's server whether it's up every half second until `healthy` says so, for up to
 * `bootMs`; then fails with `notStarted`.
 */
export function waitForServer(healthy: () => Promise<boolean>, bootMs: number, notStarted: string) {
  const checked = call(healthy);
  const late = Effect.fail(new Unanswered({ message: notStarted }));

  return checked.pipe(
    Effect.filterOrFail(
      (ok) => ok,
      () => new Unanswered({ message: "not healthy yet" }),
    ),
    Effect.retry(Schedule.spaced("500 millis")),
    Effect.timeoutOrElse({ duration: bootMs, orElse: () => late }),
  );
}
