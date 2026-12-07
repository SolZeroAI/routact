import * as Context from "effect/Context";
import type { Context as HonoContext } from "hono";
import type { Env } from "../env.ts";

/** The API Worker's bindings for the request being handled, provided per request. */
export class WorkerEnv extends Context.Service<WorkerEnv, Env>()("api/WorkerEnv") {}

/**
 * The Worker's execution context (waitUntil), read lazily: Hono throws when there is none, as in
 * tests, and inBackground (src/middleware/session.ts) then waits instead.
 */
export class WorkerExecution extends Context.Service<
  WorkerExecution,
  Pick<HonoContext, "executionCtx">
>()("api/WorkerExecution") {}
