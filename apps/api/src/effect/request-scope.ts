import * as Context from "effect/Context";
import type { AppEnv } from "../app.ts";

/**
 * What Hono's middleware resolved for this request (session, user, D1 handle, workspace), handed
 * to the Effect API while authentication still runs in Hono. When the session and workspace
 * middleware move to HttpApiMiddleware, this service is what they provide.
 */
export type RequestVariables = Partial<AppEnv["Variables"]>;

export class RequestScope extends Context.Service<RequestScope, RequestVariables>()(
  "api/RequestScope",
) {}
