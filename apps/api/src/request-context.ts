import type { Context, Env } from "hono";
import type { AppEnv } from "./app.ts";

/**
 * The parts of a request that shared helpers read: what the middleware resolved (`var`), the
 * Worker's bindings (`env`), and its execution context for work after the response. A Hono
 * context is one; the Effect API builds one from its services (src/effect/request.ts). Routes a
 * machine calls as itself read it as `RequestContext<MachineEnv>`.
 */
export type RequestContext<E extends Env = AppEnv> = Pick<
  Context<E>,
  "var" | "env" | "executionCtx"
>;

/**
 * What a middleware guard gets (src/middleware): a RequestContext whose variables it may set, like
 * Hono's `c.set`. The Effect API's middleware (src/effect/middleware.ts) runs the guards in order
 * on one record per request, which handlers then read as `c.var`.
 */
export type GuardContext<E extends Env = AppEnv> = RequestContext<E> & {
  set: <K extends keyof NonNullable<E["Variables"]>>(
    key: K,
    value: NonNullable<E["Variables"]>[K],
  ) => void;
};
