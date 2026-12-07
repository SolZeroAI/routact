import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { AppError } from "@kinhin-relay/errors";
import { effectApi, fullApi, type Service, toHttpEffect } from "effectful-better-auth";
import type { Auth } from "../auth/auth.ts";
import { openSession, withBookmark } from "./middleware.ts";
import { answerAppErrors, requestContext, requestHead } from "./request.ts";
import { CurrentSession } from "./services.ts";
import { WorkerEnv } from "./worker-env.ts";

type AuthOptions = Auth["options"];

/**
 * This request's Better Auth, through effectful-better-auth: every `api` call is an Effect that
 * fails with BetterAuthApiError. Workers only expose bindings per request, so attachSession builds
 * the instance per request (src/auth/auth.ts) and this service wraps that one.
 */
export const BetterAuth = Context.Service<Service<AuthOptions>>("api/BetterAuth");

export const betterAuthService = (auth: Auth): Service<AuthOptions> => ({
  api: effectApi(auth.api),
  full: fullApi(auth.api),
  instance: auth,
});

// Better Auth endpoints anyone can call without signing in, each capped per IP by AUTH_LIMITER:
// starting a sign-in, the CLI's device code and its polling, and agents registering and trading
// codes for tokens. Better Auth's own limiter keeps its counts in one isolate's memory, which does
// next to nothing on Workers. The cap sits well above what a person or a polling CLI (one request
// every 5 seconds) sends, so it only stops scripts.
const LIMITED_PATHS = [
  /^\/api\/auth\/sign-in\//,
  /^\/api\/auth\/sign-up\//,
  /^\/api\/auth\/device\/(code|token)$/,
  /^\/api\/auth\/oauth2\/(register|token)$/,
];

const isLimited = (request: HttpServerRequest.HttpServerRequest, path: string) =>
  request.method === "POST" && LIMITED_PATHS.some((pattern) => pattern.test(path));

const allowedBy = (limiter: RateLimit | undefined, key: string) =>
  Effect.promise(() => limiter?.limit({ key }) ?? Promise.resolve({ success: true }));

const rateLimited = () => new AppError("RATE_LIMITED", { retryAfter: 60 });

const limitAuth = Effect.fn("auth.limit")(function* (request: HttpServerRequest.HttpServerRequest) {
  const env = yield* WorkerEnv;
  const path = new URL(request.originalUrl).pathname;
  const ip = request.headers["cf-connecting-ip"] ?? "unknown";

  const checked = allowedBy(env.AUTH_LIMITER, `${ip}:${path}`);

  const decision = Match.value(isLimited(request, path)).pipe(
    Match.when(true, () => checked),
    Match.orElse(() => Effect.succeed({ success: true })),
  );

  yield* decision.pipe(Effect.filterOrFail(({ success }) => success, rateLimited));
});

// Better Auth serves its own routes (sign-in, callback, session, sign-out) under /api/auth/*.
const serve = Effect.fn("auth.serve")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { auth } = yield* CurrentSession;

  yield* limitAuth(request);

  return yield* toHttpEffect(BetterAuth).pipe(
    Effect.provideService(BetterAuth, betterAuthService(auth)),
  );
});

// What SessionMiddleware does for the API's endpoints, then Better Auth, with the D1 bookmark's
// cookie on its answer.
const openAndServe = Effect.fn("auth.openAndServe")(function* () {
  const c = yield* requestContext;
  const input = yield* requestHead;
  const opened = yield* Effect.promise(() => openSession(c, input));
  const response = yield* serve().pipe(Effect.provideService(CurrentSession, opened.session));

  return withBookmark(opened.bookmarkCookie)(response);
});

const serveWithSession = () => answerAppErrors(openAndServe());

// Its built-in error page is never shown: errors redirect to the dashboard's sign-in page
// (auth.ts onAPIError), and an old /api/auth/error link goes there too, keeping its query.
const errorPage = Effect.fn("auth.error")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const search = new URL(request.originalUrl).search;

  return HttpServerResponse.redirect(`/login${search}`);
});

export const AuthRoutesLive = Layer.mergeAll(
  HttpRouter.add("GET", "/api/auth/error", errorPage()),
  HttpRouter.add("GET", "/api/auth/*", serveWithSession()),
  HttpRouter.add("POST", "/api/auth/*", serveWithSession()),
);
