import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { errorMessage } from "../errors.ts";

/** A promise-based call (GitHub, D1, a container) that rejected, with its error's message. */
export class CallFailed extends Data.TaggedError("CallFailed")<{
  readonly message: string;
  /** What the call rejected with, for instanceof checks (GitHubAccessError). */
  readonly error: unknown;
}> {}

/**
 * Runs a promise-based call as an Effect that fails with CallFailed. Through an async function, so
 * a call that hands back a plain value (a stubbed RPC method) still settles as a promise.
 */
export function call<A>(run: () => Promise<A>) {
  return Effect.tryPromise({
    try: async () => run(),
    catch: (error) => new CallFailed({ message: errorMessage(error), error }),
  });
}
