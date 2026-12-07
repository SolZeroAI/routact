import type { AccessIdentity } from "@kinhin-relay/access";
import type { AgentPrincipal } from "./auth/agent-auth.ts";
import type { Auth, Session } from "./auth/auth.ts";
import type { Db, schema } from "./db/index.ts";
import type { Env } from "./env.ts";
import type { Flags } from "@kinhin-relay/api-types";
import { handleRequest } from "./effect/handler.ts";
import { withLogContext } from "./log.ts";

/** The API's bindings and what its middleware resolves for a request (`c.var`). */
export interface AppEnv {
  Bindings: Env;
  Variables: {
    auth: Auth;
    user: Session["user"] | null;
    session: Session["session"] | null;
    // Set by d1Session.
    db: Db;
    workspace: typeof schema.workspace.$inferSelect;
    role: string;
    // Set by requireAccess on /api/admin/*.
    accessIdentity: AccessIdentity;
    // Set by attachSession when the request carries an agent access token (agent-auth.ts).
    agent?: AgentPrincipal;
    // Flag values already evaluated for this request (src/flags.ts).
    flags?: Partial<Flags>;
  };
}

/**
 * The API Worker's fetch handler: every path is under /api, so the dashboard can call it
 * same-origin, and the Effect HttpApi (src/effect) answers it. Every log line during a request
 * carries its request id (Cloudflare's Ray ID), and the ids later middleware learns, such as the
 * user (annotate).
 */
function fetch(request: Request, env: Env, executionCtx?: ExecutionContext) {
  return withLogContext({ requestId: request.headers.get("cf-ray") ?? crypto.randomUUID() }, () =>
    handleRequest(request, env, executionCtx),
  );
}

// A Request passed as it is keeps its own properties, such as the `cf` a test gives it.
const toRequest = (input: string | Request, init: RequestInit | undefined) => {
  if (input instanceof Request) return init ? new Request(input, init) : input;

  return new Request(new URL(input, "http://localhost"), init);
};

export const app = {
  fetch,
  /** fetch for tests: a path on a local URL (`app.request("/api/health", {}, env)`) or a Request. */
  request: (
    input: string | Request,
    init: RequestInit | undefined,
    env: Env,
    executionCtx?: ExecutionContext,
  ) => fetch(toRequest(input, init), env, executionCtx),
};
