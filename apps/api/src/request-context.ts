import type { Context } from "hono";
import type { AppEnv } from "./app.ts";

/**
 * The parts of a request that shared helpers read: what the middleware resolved (`var`), the
 * Worker's bindings (`env`), and its execution context for work after the response. A Hono
 * context is one; the Effect API builds one from its services (src/effect/request.ts).
 */
export type RequestContext = Pick<Context<AppEnv>, "var" | "env" | "executionCtx">;
