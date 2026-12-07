import * as Context from "effect/Context";
import type { Env } from "../env.ts";

/** The API Worker's bindings for the request being handled, provided per request. */
export class WorkerEnv extends Context.Service<WorkerEnv, Env>()("api/WorkerEnv") {}
