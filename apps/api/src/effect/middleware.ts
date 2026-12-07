import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import { Cookies, HttpServerResponse } from "effect/http";
import type { HttpApiMiddleware } from "effect/http-api";
import { feedbackBodyLimit } from "../feedback/store.ts";
import { requireAccess, requireOperator } from "../middleware/admin.ts";
import { d1Session } from "../middleware/d1-session.ts";
import { requireMachine, type MachineEnv } from "../middleware/machine.ts";
import { attachSession, requireUser } from "../middleware/session.ts";
import { requireWorkspace } from "../middleware/workspace.ts";
import { requireManager } from "../auth/roles.ts";
import { loadCatalog } from "../providers/catalog/provider-catalog.ts";
import { createDb } from "../db/index.ts";
import type { GuardContext } from "../request-context.ts";
import { asOwner } from "../routes/machines/machine-evaluations.ts";
import { requireMember } from "../routes/workspaces.ts";
import {
  AccessMiddleware,
  SessionMiddleware,
  UserMiddleware,
  WorkspaceMiddleware,
  MemberMiddleware,
  ManagerMiddleware,
  OperatorMiddleware,
  MachineMiddleware,
  OwnerMiddleware,
  FeedbackLimitMiddleware,
} from "./middleware-tags.ts";
import {
  answerAppErrors,
  guardContext,
  requestHead,
  type RequestInput,
  requestInput,
} from "./request.ts";

/**
 * The API's middleware (src/middleware's guards), attached per endpoint in api.ts. Each runs its
 * guard on the request's variables (RequestScope) before the handler, in the order the endpoint
 * lists them last to first (HttpApiBuilder wraps the handler in each one in turn). A guard that
 * fails answers with its AppError, and Set-Cookie headers a guard adds reach the response either
 * way.
 */
type Guard = (c: GuardContext, input: RequestInput) => Promise<Response | void | undefined>;

type HttpEffect = Parameters<HttpApiMiddleware.HttpApiMiddleware<never, never, never>>[0];

/** Adds Set-Cookie headers to a response. */
export const withCookies = (setCookies: ReadonlyArray<string>) =>
  HttpServerResponse.mergeCookies(Cookies.fromSetCookie(setCookies));

const answerEarly = (early: Response | void | undefined, httpEffect: HttpEffect) =>
  Match.value(early).pipe(
    Match.when(Match.instanceOf(Response), (response) =>
      Effect.succeed(HttpServerResponse.fromWeb(response)),
    ),
    Match.orElse(() => httpEffect),
  );

const guarded = (guard: Guard, read = requestHead) =>
  Effect.fn("middleware.guard")(function* (httpEffect: HttpEffect) {
    const c = yield* guardContext;
    const input = yield* read;

    const checked = Effect.promise(() => guard(c, input)).pipe(
      Effect.flatMap((early) => answerEarly(early, httpEffect)),
    );

    const response = yield* answerAppErrors(checked);

    return withCookies(input.response.headers.getSetCookie())(response);
  });

// The routes a machine calls as itself read the machine's variables (MachineEnv).
const asMachineGuard =
  (guard: (c: GuardContext<MachineEnv>, input: RequestInput) => Promise<void>): Guard =>
  (c, input) =>
    // SAFETY: MachineEnv only adds `machine` and `machineDb` to the same variables record, which
    // requireMachine sets before any guard that reads them.
    guard(c as GuardContext<MachineEnv>, input);

/**
 * SessionMiddleware's work, which Better Auth's own routes run too (auth.ts): this request's Better
 * Auth, user and session, its D1 session, and the provider list. Gives the D1 bookmark's
 * Set-Cookie for the response.
 */
export async function openSession(c: GuardContext, input: RequestInput) {
  await attachSession(c, input);
  const bookmarkCookie = d1Session(c, input);
  await loadCatalog(createDb(c.env.DB));

  return bookmarkCookie;
}

const session = Effect.fn("middleware.session")(function* (httpEffect: HttpEffect) {
  const c = yield* guardContext;
  const input = yield* requestHead;

  const opened = Effect.promise(() => openSession(c, input));

  const answered = opened.pipe(
    Effect.flatMap((bookmarkCookie) =>
      Effect.map(httpEffect, (response) =>
        withCookies(Arr.fromNullishOr(bookmarkCookie()))(response),
      ),
    ),
  );

  return yield* answerAppErrors(answered);
});

export const MiddlewareLive = Layer.mergeAll(
  Layer.succeed(AccessMiddleware, guarded(requireAccess)),
  Layer.succeed(SessionMiddleware, session),
  Layer.succeed(UserMiddleware, guarded(requireUser)),
  Layer.succeed(WorkspaceMiddleware, guarded(requireWorkspace)),
  Layer.succeed(MemberMiddleware, guarded(requireMember)),
  Layer.succeed(ManagerMiddleware, guarded(requireManager)),
  Layer.succeed(OperatorMiddleware, guarded(requireOperator)),
  Layer.succeed(MachineMiddleware, guarded(asMachineGuard(requireMachine))),
  Layer.succeed(OwnerMiddleware, guarded(asMachineGuard(asOwner))),
  Layer.succeed(FeedbackLimitMiddleware, guarded(feedbackBodyLimit, requestInput)),
);
