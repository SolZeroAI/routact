import type { Context } from "hono";
import type { AppEnv } from "./app.ts";

/**
 * The parts of a request that shared helpers read: what the middleware resolved (`var`) and the
 * Worker's bindings (`env`). A Hono context is one; the Effect API builds one from its RequestScope
 * and WorkerEnv services (src/effect/request.ts).
 */
export type RequestContext = Pick<Context<AppEnv>, "var" | "env">;
