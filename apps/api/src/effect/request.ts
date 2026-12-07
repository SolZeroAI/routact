import { AppError } from "@kinhin-relay/errors";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Record from "effect/Record";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { MachineEnv } from "../middleware/machine.ts";
import type { RequestContext } from "../request-context.ts";
import { RequestScope } from "./request-scope.ts";
import { WorkerEnv, WorkerExecution } from "./worker-env.ts";

/** The request's middleware variables and bindings, in the shape shared helpers take. */
export const requestContext = Effect.gen(function* () {
  const env = yield* WorkerEnv;
  const scope = yield* RequestScope;
  const execution = yield* WorkerExecution;

  const context: RequestContext = {
    var: scope,
    env,
    get executionCtx() {
      return execution.executionCtx;
    },
  };

  return context;
});

/** The request body as JSON, or null when it isn't JSON, like Hono's `c.req.json().catch(...)`. */
export const jsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  return yield* Effect.orElseSucceed(request.json, () => null);
});

const toAppError = <E>(cause: Cause.Cause<E>) =>
  Match.value(Cause.squash(cause)).pipe(
    Match.when(Match.instanceOf(AppError), (known) => known),
    Match.orElse((squashed) => new AppError("INTERNAL_ERROR", { cause: squashed })),
  );

const retryAfter = (error: AppError): Record<string, string> =>
  Match.value(error.retryAfter).pipe(
    Match.when(Match.undefined, () => ({})),
    Match.orElse((seconds) => ({ "retry-after": String(seconds) })),
  );

const isServerError = (error: AppError) => Effect.succeed(error.status >= 500);

const logIfServerError = (error: AppError) =>
  Effect.logError("request failed", { code: error.code, error: error.cause ?? error }).pipe(
    Effect.when(isServerError(error)),
  );

const errorResponse = (error: AppError) =>
  HttpServerResponse.jsonUnsafe(error.toJSON(), {
    status: error.status,
    headers: retryAfter(error),
  });

/**
 * Answers an AppError (failed or thrown) with its status and body, the way the Hono app's error
 * handler does (src/errors.ts), so moved routes answer failures exactly as before. Anything else
 * is an INTERNAL_ERROR.
 */
export const answerAppErrors = Effect.catchCause(<E>(cause: Cause.Cause<E>) =>
  Effect.succeed(toAppError(cause)).pipe(Effect.tap(logIfServerError), Effect.map(errorResponse)),
);

/** Fails with `code` (as an AppError) when `value` is null or undefined. */
export const requirePresent = <A>(
  value: A | null | undefined,
  code: ConstructorParameters<typeof AppError>[0],
) => Effect.fromNullishOr(value).pipe(Effect.mapError(() => new AppError(code)));

/** What a shared route handler sets on its answer besides the JSON body. */
export type ResponseInit = { status: number; readonly headers: Headers };

/**
 * A request as the shared route handlers (src/routes) read it: the query (the first value of each
 * name, as Hono's `c.req.query()`), the path params, the JSON body (null when there's none, as
 * `c.req.json().catch(() => null)`) and the raw headers. `response` is theirs to set a status or
 * headers (set-cookie) on.
 */
export type RequestInput = {
  readonly query: Record<string, string>;
  readonly params: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
  /** The raw body, for a signature over it (Stripe's webhook). */
  readonly text: string;
  readonly headers: Headers;
  readonly url: URL;
  readonly method: string;
  /** The Worker's own Request, with its `cf` properties, when the runtime gave one. */
  readonly raw: Request<unknown, unknown> | undefined;
  readonly response: ResponseInit;
};

const webRequest = (source: HttpServerRequest.HttpServerRequest["source"]) =>
  Match.value(source).pipe(
    Match.when(Match.instanceOf(Request), (raw) => raw),
    Match.orElse(() => undefined),
  );

const firstValue = (value: string | ReadonlyArray<string>) => Arr.ensure(value).at(0) ?? "";

/** The request's input for the shared route handlers (src/routes). */
export const requestInput = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const search = yield* HttpServerRequest.ParsedSearchParams;
  const params = yield* HttpRouter.params;
  const body = yield* jsonBody;
  const text = yield* Effect.orElseSucceed(request.text, () => "");

  const input: RequestInput = {
    query: Record.map(search, firstValue),
    params,
    body,
    text,
    headers: new Headers(request.headers),
    url: new URL(request.originalUrl),
    method: request.method,
    raw: webRequest(request.source),
    response: { status: 200, headers: new Headers() },
  };

  return input;
});

// A 101 (a Durable Object accepting a WebSocket) carries the socket, which a copied Response would
// lose, so it goes back as it is.
export function fromWebResponse(response: Response) {
  return Match.value(response.status).pipe(
    Match.when(101, () => HttpServerResponse.raw(response)),
    Match.orElse(() => HttpServerResponse.fromWeb(response)),
  );
}

/**
 * An endpoint handler that runs a shared route handler (src/routes) with the request's context and
 * input, and answers with what it returns: a web Response as it is (a redirect), anything else as
 * JSON with the status and headers it set, or its AppError.
 */
export function fromRoute<A>(
  name: string,
  run: (c: RequestContext, input: RequestInput) => Promise<A>,
) {
  const handle = Effect.fn(name)(function* () {
    const c = yield* requestContext;
    const input = yield* requestInput;
    const result = yield* Effect.promise(() => run(c, input));

    return Match.value(result).pipe(
      Match.when(Match.instanceOf(Response), fromWebResponse),
      Match.orElse((json) => HttpServerResponse.jsonUnsafe(json, input.response)),
    );
  });

  return () => answerAppErrors(handle());
}

/**
 * fromRoute for the routes a machine calls as itself: requireMachine (app.ts) has put the machine
 * and its database handle on the request's variables.
 */
export function fromMachineRoute<A>(
  name: string,
  run: (c: RequestContext<MachineEnv>, input: RequestInput) => Promise<A>,
) {
  // SAFETY: requireMachine runs before every route served this way and sets `machine` and
  // `machineDb`, which RequestScope carries over from Hono's variables.
  return fromRoute(name, run as (c: RequestContext, input: RequestInput) => Promise<A>);
}
