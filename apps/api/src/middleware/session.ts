import type { RequestInput } from "../effect/request.ts";
import type { GuardContext, RequestContext } from "../request-context.ts";
import { agentBearer, agentMayCall, agentSession } from "../auth/agent-auth.ts";
import { createAuth } from "../auth/auth.ts";
import { AppError } from "@kinhin-relay/errors";
import { annotate } from "../tracing.ts";

// Builds this request's auth instance and attaches the signed-in user and session, or null.
// An agent access token (agent-auth.ts) attaches its user and c.var.agent instead of a session, and
// may only reach the read-only agent routes, at AGENT_LIMITER's rate.
export const attachSession = async (c: GuardContext, input: RequestInput) => {
  const url = input.url;
  const auth = createAuth(c.env, waitUntil(c), url.hostname);
  c.set("auth", auth);
  const token = agentBearer(input.headers);

  if (token) {
    const result = await agentSession(c.env, auth, token);

    if (!result) throw new AppError("INVALID_TOKEN");
    annotate({ "user.id": result.user.id, "kinhin-relay.agent_grant_id": result.agent.grantId });

    if (!agentMayCall(input.method, url.pathname)) {
      throw new AppError("AGENT_NOT_ALLOWED");
    }

    const limit = await c.env.AGENT_LIMITER?.limit({
      key: `${result.user.id}:${result.agent.grantId}`,
    });

    if (limit && !limit.success) {
      throw new AppError("RATE_LIMITED", { retryAfter: 60 });
    }

    c.set("user", result.user);
    c.set("session", null);
    c.set("agent", result.agent);

    return;
  }

  const result = await auth.api.getSession({ headers: input.headers });
  c.set("user", result?.user ?? null);
  c.set("session", result?.session ?? null);
  annotate({ "user.id": result?.user.id });
};

// The request's waitUntil, or undefined where Hono has no ExecutionContext (app.request in tests).
export function waitUntil(c: Pick<RequestContext, "executionCtx">) {
  try {
    const ctx = c.executionCtx;

    return (promise: Promise<unknown>) => ctx.waitUntil(promise);
  } catch {
    return undefined;
  }
}

// Runs `promise` after the response where there's a waitUntil, else waits for it (tests).
export async function inBackground(
  c: Pick<RequestContext, "executionCtx">,
  promise: Promise<unknown>,
) {
  const defer = waitUntil(c);

  if (defer) defer(promise);
  else await promise;
}

export const requireUser = async (c: RequestContext) => {
  if (!c.var.user) throw new AppError("UNAUTHENTICATED");
};
