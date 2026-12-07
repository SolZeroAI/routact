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
