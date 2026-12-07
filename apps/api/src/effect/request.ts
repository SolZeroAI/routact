import { AppError } from "@kinhin-relay/errors";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import { HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";
import { log } from "../log.ts";
import type { MachineEnv } from "../middleware/machine.ts";
import type { RequestContext } from "../request-context.ts";
import {
  AccessIdentity,
  CurrentMachine,
  CurrentRole,
  CurrentSession,
  CurrentWorkspace,
  MachineOwner,
} from "./services.ts";
import { WorkerEnv, WorkerExecution } from "./worker-env.ts";

// Read through serviceOption: HttpApiBuilder builds middleware with the API's layer, but
// toWebHandler provides the bindings per request (handler.ts), and each middleware provides its
// own service to the endpoints that list it.
const perRequest = <I, S>(key: Context.Key<I, S>) =>
  Effect.serviceOption(key).pipe(Effect.map(Option.getOrThrow));

const provided = <I, S>(key: Context.Key<I, S>) =>
  Effect.serviceOption(key).pipe(Effect.map(Option.getOrUndefined));

/**
 * The request's bindings and what its middleware resolved (services.ts), in the shape shared
 * helpers take: `c.var` holds each provided service's fields.
 */
export const requestContext = Effect.gen(function* () {
  const env = yield* perRequest(WorkerEnv);
  const execution = yield* perRequest(WorkerExecution);
  const session = yield* provided(CurrentSession);
  const workspace = yield* provided(CurrentWorkspace);
  const role = yield* provided(CurrentRole);
  const machine = yield* provided(CurrentMachine);
  const owner = yield* provided(MachineOwner);
  const accessIdentity = yield* provided(AccessIdentity);

  const variables = {
    ...session,
    ...workspace,
    ...role,
    ...machine,
    ...owner,
    accessIdentity,
    flags: {},
  };

  const context: RequestContext = {
    // SAFETY: a field is only read by handlers whose endpoint lists the middleware that provides
    // it (api.ts).
    var: variables as RequestContext["var"],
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

// No endpoint for this method and path is NOT_FOUND; any other server error is internal.
const fromServerError = (error: HttpServerError.HttpServerError) =>
  Match.value(error.reason).pipe(
    Match.when(Match.instanceOf(HttpServerError.RouteNotFound), () => new AppError("NOT_FOUND")),
    Match.orElse(() => new AppError("INTERNAL_ERROR", { cause: error })),
  );

export const toAppError = <E>(cause: Cause.Cause<E>) =>
  Match.value(Cause.squash(cause)).pipe(
    Match.when(Match.instanceOf(AppError), (known) => known),
    Match.when(Match.instanceOf(HttpServerError.HttpServerError), fromServerError),
    Match.orElse((squashed) => new AppError("INTERNAL_ERROR", { cause: squashed })),
  );

const retryAfter = (error: AppError): Record<string, string> =>
  Match.value(error.retryAfter).pipe(
    Match.when(Match.undefined, () => ({})),
    Match.orElse((seconds) => ({ "retry-after": String(seconds) })),
  );

const isServerError = (error: AppError) => Effect.succeed(error.status >= 500);

const logIfServerError = (error: AppError) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;

    log.error("http.request_failed", "request failed", {
      code: error.code,
      method: request.method,
      path: new URL(request.originalUrl).pathname,
      error: error.cause ?? error,
    });
  }).pipe(Effect.when(isServerError(error)));

export const errorResponse = (error: AppError) =>
  HttpServerResponse.jsonUnsafe(error.toJSON(), {
    status: error.status,
    headers: retryAfter(error),
  });

/**
 * The API's one error answer: an AppError (failed or thrown) with its status, body and retry time.
 * A request no endpoint matches is NOT_FOUND, and anything else is an INTERNAL_ERROR, with the
 * real error in the logs and not in the response.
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

const readInput = Effect.fn("request.input")(function* (withBody: boolean) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const search = yield* HttpServerRequest.ParsedSearchParams;
  const params = yield* HttpRouter.params;

  const body = Match.value(withBody).pipe(
    Match.when(true, () => jsonBody),
    Match.orElse(() => Effect.succeed(null)),
  );

  const text = Match.value(withBody).pipe(
    Match.when(true, () => Effect.orElseSucceed(request.text, () => "")),
    Match.orElse(() => Effect.succeed("")),
  );

  const input: RequestInput = {
    query: Record.map(search, firstValue),
    params,
    body: yield* body,
    text: yield* text,
    headers: new Headers(request.headers),
    url: new URL(request.originalUrl),
    method: request.method,
    raw: webRequest(request.source),
    response: { status: 200, headers: new Headers() },
  };

  return input;
});

/** The request's input for the shared route handlers (src/routes). */
export const requestInput = readInput(true);

/**
 * requestInput without the body, for middleware: reading it would use up the Worker's own
 * Request, which Better Auth's handler reads after them.
 */
export const requestHead = readInput(false);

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
 * fromRoute for the routes a machine calls as itself: MachineMiddleware (api.ts) has put the machine
 * and its database handle on the request's variables.
 */
export function fromMachineRoute<A>(
  name: string,
  run: (c: RequestContext<MachineEnv>, input: RequestInput) => Promise<A>,
) {
  // SAFETY: every endpoint served this way lists MachineMiddleware (api.ts), which provides
  // `machine` and `machineDb`.
  return fromRoute(name, run as (c: RequestContext, input: RequestInput) => Promise<A>);
}
