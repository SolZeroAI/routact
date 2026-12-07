import type { AppEnv } from "./app.ts";

/** A request's bindings and the variables its middleware resolves, as AppEnv and MachineEnv. */
type ApiEnv = { Bindings: object; Variables: object };

/**
 * The parts of a request that shared helpers read: what the middleware resolved (`var`), the
 * Worker's bindings (`env`), and its execution context for work after the response. The Effect API
 * builds one from its services (src/effect/request.ts). Routes a machine calls as itself read it as
 * `RequestContext<MachineEnv>`.
 */
export type RequestContext<E extends ApiEnv = AppEnv> = {
  readonly var: Readonly<E["Variables"]>;
  readonly env: E["Bindings"];
  readonly executionCtx: ExecutionContext;
};
