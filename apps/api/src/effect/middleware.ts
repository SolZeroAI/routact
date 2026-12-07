import * as Arr from "effect/Array";
import type * as Context from "effect/Context";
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
import type { RequestContext } from "../request-context.ts";
import { asOwner } from "../routes/machines/machine-evaluations.ts";
import { requireMember } from "../routes/workspaces.ts";
import {
  AccessMiddleware,
  FeedbackLimitMiddleware,
  MachineMiddleware,
  ManagerMiddleware,
  MemberMiddleware,
  OperatorMiddleware,
  OwnerMiddleware,
  SessionMiddleware,
  UserMiddleware,
  WorkspaceMiddleware,
} from "./middleware-tags.ts";
import {
  answerAppErrors,
  requestContext,
  requestHead,
  type RequestInput,
  requestInput,
} from "./request.ts";
import {
  AccessIdentity,
  CurrentMachine,
  CurrentRole,
  CurrentSession,
  CurrentWorkspace,
  MachineOwner,
} from "./services.ts";

/**
 * The API's middleware, attached per endpoint in api.ts. Each runs a guard from src/middleware on
 * the request's context so far, and provides what it resolved as a service (services.ts) to the
 * middleware inside it and the handler. HttpApiBuilder wraps the handler in each one in turn, so
 * an endpoint lists them last to first. A guard that fails answers with its AppError, and the
 * Set-Cookie headers a guard adds reach the response either way.
 */
type Check<A> = (c: RequestContext, input: RequestInput) => Promise<A>;

type Handler<Provides> = Parameters<HttpApiMiddleware.HttpApiMiddleware<Provides, never, never>>[0];

/** Adds Set-Cookie headers to a response. */
export const withCookies = (setCookies: ReadonlyArray<string>) =>
  HttpServerResponse.mergeCookies(Cookies.fromSetCookie(setCookies));

const answered = <A, Provides>(
  check: Check<A>,
  then: (value: A, handler: Handler<Provides>) => Handler<never>,
  read = requestHead,
) =>
  Effect.fn("middleware")(function* (handler: Handler<Provides>) {
    const c = yield* requestContext;
    const input = yield* read;

    const checked = Effect.promise(() => check(c, input)).pipe(
      Effect.flatMap((value) => then(value, handler)),
    );

    const response = yield* answerAppErrors(checked);

    return withCookies(input.response.headers.getSetCookie())(response);
  });

/** Runs a guard that only lets the request through or fails. */
const checking = (check: Check<void>, read = requestHead) =>
  answered<void, never>(check, (_, handler) => handler, read);

/** Runs a guard and provides what it resolved as `tag`. */
const providing = <I, S>(tag: Context.Key<I, S>, check: Check<S>) =>
  answered<S, I>(check, (value, handler) => Effect.provideService(handler, tag, value));

// The routes a machine calls as itself read the machine's variables (MachineEnv).
const asMachine =
  <A>(check: (c: RequestContext<MachineEnv>, input: RequestInput) => Promise<A>): Check<A> =>
  (c, input) =>
    // SAFETY: OwnerMiddleware sits inside MachineMiddleware on every endpoint (api.ts), which
    // provides `machine` and `machineDb`.
    check(c as RequestContext<MachineEnv>, input);

/**
 * SessionMiddleware's work, which Better Auth's own routes run too (auth.ts): this request's Better
 * Auth, who is signed in, its D1 session, and the provider list. `bookmarkCookie` gives the D1
 * bookmark's Set-Cookie for the response.
 */
export async function openSession(c: RequestContext, input: RequestInput) {
  const signedIn = await attachSession(c, input);
  const { db, bookmarkCookie } = d1Session(c, input);
  await loadCatalog(createDb(c.env.DB));

  return { session: { ...signedIn, db }, bookmarkCookie };
}

/** Adds the D1 bookmark's Set-Cookie, when it moved, to a response. */
export const withBookmark = (bookmarkCookie: () => string | undefined) =>
  HttpServerResponse.mergeCookies(Cookies.fromSetCookie(Arr.fromNullishOr(bookmarkCookie())));

const session = answered<Awaited<ReturnType<typeof openSession>>, CurrentSession>(
  openSession,
  (opened, handler) =>
    Effect.provideService(handler, CurrentSession, opened.session).pipe(
      Effect.map(withBookmark(opened.bookmarkCookie)),
    ),
);

// Access answers with its own 403 when the JWT is missing or wrong.
const access = answered<Awaited<ReturnType<typeof requireAccess>>, AccessIdentity>(
  requireAccess,
  (gate, handler) =>
    Match.value(gate).pipe(
      Match.when(Match.instanceOf(Response), (response) =>
        Effect.succeed(HttpServerResponse.fromWeb(response)),
      ),
      Match.orElse((identity) => Effect.provideService(handler, AccessIdentity, identity)),
    ),
);

export const MiddlewareLive = Layer.mergeAll(
  Layer.succeed(AccessMiddleware, access),
  Layer.succeed(SessionMiddleware, session),
  Layer.succeed(UserMiddleware, checking(requireUser)),
  Layer.succeed(WorkspaceMiddleware, providing(CurrentWorkspace, requireWorkspace)),
  Layer.succeed(MemberMiddleware, providing(CurrentRole, requireMember)),
  Layer.succeed(ManagerMiddleware, checking(requireManager)),
  Layer.succeed(OperatorMiddleware, checking(requireOperator)),
  Layer.succeed(MachineMiddleware, providing(CurrentMachine, requireMachine)),
  Layer.succeed(OwnerMiddleware, providing(MachineOwner, asMachine(asOwner))),
  Layer.succeed(FeedbackLimitMiddleware, checking(feedbackBodyLimit, requestInput)),
);
