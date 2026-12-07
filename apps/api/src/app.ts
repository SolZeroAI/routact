import { Hono } from "hono";
import { routePath } from "hono/route";
import { AppError } from "@kinhin-relay/errors";
import type { AccessIdentity } from "@kinhin-relay/access";
import type { AgentPrincipal } from "./auth/agent-auth.ts";
import type { Auth, Session } from "./auth/auth.ts";
import type { Db, schema } from "./db/index.ts";
import type { Env } from "./env.ts";
import type { Flags } from "@kinhin-relay/api-types";
import { respondError } from "./errors.ts";
import { handleEffectRequest } from "./effect/handler.ts";
import { renameSpan } from "./tracing.ts";
import { withLogContext } from "./log.ts";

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

// Everything lives under /api so the dashboard can call it same-origin.
export const app = new Hono<AppEnv>().basePath("/api");

// Every log line during a request carries its request id (Cloudflare's Ray ID), and the ids later
// middleware learns, such as the user (annotate). Name each request's trace after the route it
// matched (`GET /api/machines/:id`), so traces group by endpoint rather than by URL.
app.use("*", (c, next) =>
  withLogContext({ requestId: c.req.header("cf-ray") ?? crypto.randomUUID() }, async () => {
    await next();
    renameSpan(`${c.req.method} ${routePath(c, -1)}`);
  }),
);

// Public routes. These never touch auth, and only the unsubscribe link touches D1.
// Paths the Effect HttpApi owns (src/effect). Each Hono module moves there in turn.
app.get("/health", handleEffectRequest);

app.get("/status", handleEffectRequest);

// Signed unsubscribe links from emails: no session, only D1 when one is used.
app.get("/unsubscribe/:token", handleEffectRequest);

app.post("/unsubscribe/:token", handleEffectRequest);

// Operator admin: everything under /api/admin checks the Access JWT (docs/cloudflare-access.md),
// through AccessMiddleware on each endpoint (src/effect/api.ts). Webhook dead letters need no
// session or D1, so they work while D1 is down.
app.get("/admin/webhooks/dead-letters", handleEffectRequest);

app.post("/admin/webhooks/dead-letters/replay", handleEffectRequest);

app.post("/admin/webhooks/dead-letters/:id/replay", handleEffectRequest);

app.delete("/admin/webhooks/dead-letters/:id", handleEffectRequest);

// Stripe's webhook: signed by Stripe, so no session; it opens D1 itself.
app.post("/stripe/webhook", handleEffectRequest);

// Every route below runs SessionMiddleware (src/effect/middleware.ts), so it sees c.var.auth,
// c.var.user, c.var.session and c.var.db, and the provider list is loaded. Each endpoint in
// src/effect/api.ts lists the rest of its middleware.
// Better Auth (src/effect/auth.ts): sign-in, sessions, device codes and agent OAuth.
app.on(["GET", "POST"], "/auth/*", handleEffectRequest);

app.get("/me", handleEffectRequest);

app.get("/me/notifications", handleEffectRequest);

app.put("/me/notifications/:type", handleEffectRequest);

app.post("/me/legal", handleEffectRequest);

app.put("/me/time-zone", handleEffectRequest);

app.put("/me/analytics", handleEffectRequest);

app.get("/me/deletion", handleEffectRequest);

app.delete("/me", handleEffectRequest);

app.get("/flags", handleEffectRequest);

app.get("/workspaces/current", handleEffectRequest);

app.get("/workspaces/enterprises", handleEffectRequest);

app.get("/workspaces/current/machine-counts", handleEffectRequest);

app.get("/workspaces/current/setup", handleEffectRequest);

app.get("/workspaces/:id/runner-order", handleEffectRequest);

app.put("/workspaces/:id/runner-order", handleEffectRequest);

app.delete("/workspaces/:id/runner-order", handleEffectRequest);

app.get("/workspaces/:id/provider-apps", handleEffectRequest);

app.get("/workspaces/:id/router-setup", handleEffectRequest);

app.get("/workspaces/:id/auto-jobs", handleEffectRequest);

app.put("/workspaces/:id/auto-size", handleEffectRequest);

app.put("/workspaces/:id/auto-jobs/:jobId", handleEffectRequest);

app.get("/workspaces/:id/repo-checks", handleEffectRequest);

app.get("/workspaces/:id/runner-group-check", handleEffectRequest);

app.put("/workspaces/:id/planned-sizes", handleEffectRequest);

app.get("/workspaces/:id/public-repos", handleEffectRequest);

app.get("/workspaces/:id/provider-health", handleEffectRequest);

app.get("/workspaces/:id/route-outcomes", handleEffectRequest);

app.get("/workspaces/:id/unroutable", handleEffectRequest);

app.put("/workspaces/:id/provider-health", handleEffectRequest);

app.get("/workspaces/:id/ai", handleEffectRequest);

app.put("/workspaces/:id/ai", handleEffectRequest);

app.delete("/workspaces/:id/ai/answers", handleEffectRequest);

app.get("/workspaces/:id/retry-settings", handleEffectRequest);

app.put("/workspaces/:id/retry-settings", handleEffectRequest);

app.delete("/workspaces/:id/provider-health/:key/:label", handleEffectRequest);

app.get("/activity", handleEffectRequest);

app.get("/activity/options", handleEffectRequest);

app.get("/usage", handleEffectRequest);

app.get("/usage/flow", handleEffectRequest);

app.get("/usage/pull-requests", handleEffectRequest);

app.get("/usage/breakdown", handleEffectRequest);

app.get("/usage/checks", handleEffectRequest);

app.get("/usage/actions", handleEffectRequest);

app.post("/usage/actions/refresh", handleEffectRequest);

app.get("/signals", handleEffectRequest);

app.get("/signals/runs", handleEffectRequest);

app.get("/job-times", handleEffectRequest);

app.get("/job-times/runs", handleEffectRequest);

app.get("/job-times/workflow", handleEffectRequest);

app.get("/job-times/types", handleEffectRequest);

app.get("/job-times/machines", handleEffectRequest);

app.get("/job-times/runner", handleEffectRequest);

app.get("/runs", handleEffectRequest);

app.get("/runs/filters", handleEffectRequest);

app.get("/runs/live", handleEffectRequest);

app.get("/runs/jobs", handleEffectRequest);

app.get("/runs/jobs/:jobId/steps", handleEffectRequest);

app.get("/runs/jobs/:jobId/failure", handleEffectRequest);

app.get("/runs/:repositoryId/:runId/:runAttempt/jobs", handleEffectRequest);

app.get("/runs/:repositoryId/:runId/:runAttempt/failures", handleEffectRequest);

app.get("/providers/catalog", handleEffectRequest);

app.get("/providers/connections", handleEffectRequest);

app.get("/providers/blacksmith/minutes", handleEffectRequest);

app.get("/providers/checklane/minutes", handleEffectRequest);

app.get("/providers/groundbox/minutes", handleEffectRequest);

app.get("/providers/spend", handleEffectRequest);

app.get("/providers/boat/readiness", handleEffectRequest);

app.get("/providers/boat/connect", handleEffectRequest);

app.get("/providers/boat/callback", handleEffectRequest);

app.get("/providers/groundbox/connect", handleEffectRequest);

app.get("/providers/groundbox/callback", handleEffectRequest);

app.put("/providers/:provider/connection", handleEffectRequest);

app.post("/providers/:provider/connection/test", handleEffectRequest);

app.delete("/providers/:provider/connection", handleEffectRequest);

app.get("/providers", handleEffectRequest);

app.get("/providers/:provider/trends", handleEffectRequest);

app.get("/providers/:provider", handleEffectRequest);

app.get("/provider-account", handleEffectRequest);

app.put("/provider-account", handleEffectRequest);

app.post("/provider-account/hide", handleEffectRequest);

app.post("/provider-account/check", handleEffectRequest);

app.get("/evaluations/workflows", handleEffectRequest);

app.get("/evaluations/history", handleEffectRequest);

app.get("/evaluations/providers", handleEffectRequest);

app.get("/evaluations/provider-app", handleEffectRequest);

app.get("/evaluations/recent", handleEffectRequest);

app.get("/evaluations", handleEffectRequest);

app.post("/evaluations", handleEffectRequest);

app.get("/evaluations/:id", handleEffectRequest);

app.get("/evaluations/:id/jobs/:jobId/failure", handleEffectRequest);

app.post("/evaluations/:id/retry", handleEffectRequest);

app.post("/evaluations/:id/cancel", handleEffectRequest);

app.get("/github/install", handleEffectRequest);

app.get("/github/signup", handleEffectRequest);

app.get("/github/setup", handleEffectRequest);

app.get("/github/installations/:id/rate-limit", handleEffectRequest);

app.get("/machines/me/evaluations/workflows", handleEffectRequest);

app.get("/machines/me/evaluations/history", handleEffectRequest);

app.get("/machines/me/evaluations/providers", handleEffectRequest);

app.get("/machines/me/evaluations/provider-app", handleEffectRequest);

app.get("/machines/me/evaluations/recent", handleEffectRequest);

app.get("/machines/me/evaluations", handleEffectRequest);

app.post("/machines/me/evaluations", handleEffectRequest);

app.get("/machines/me/evaluations/:id", handleEffectRequest);

app.get("/machines/me/evaluations/:id/jobs/:jobId/failure", handleEffectRequest);

app.post("/machines/me/evaluations/:id/retry", handleEffectRequest);

app.post("/machines/me/evaluations/:id/cancel", handleEffectRequest);

app.get("/machines/device", handleEffectRequest);

app.post("/machines/deny", handleEffectRequest);

app.post("/machines/approve", handleEffectRequest);

app.post("/machines/claim", handleEffectRequest);

app.get("/machines/connect", handleEffectRequest);

app.get("/machines/me", handleEffectRequest);

app.post("/machines/me/feedback", handleEffectRequest);

app.put("/machines/me/sharing", handleEffectRequest);

app.get("/machines/me/jobs", handleEffectRequest);

app.get("/machines/me/jobs/:jobId", handleEffectRequest);

app.get("/machines/me/jobs/:jobId/failure", handleEffectRequest);

app.get("/machines/me/workspaces", handleEffectRequest);

app.put("/machines/me/workspaces/:workspaceId", handleEffectRequest);

app.delete("/machines/me/workspaces/:workspaceId", handleEffectRequest);

app.put("/machines/me/providers/:provider/connection", handleEffectRequest);

app.post("/machines/me/:action{pause|resume}", handleEffectRequest);

app.post("/machines/:id/:action{pause|resume}", handleEffectRequest);

app.delete("/machines/:id/health", handleEffectRequest);

app.put("/machines/:id/sharing", handleEffectRequest);

app.get("/machines/mine", handleEffectRequest);

app.get("/machines", handleEffectRequest);

app.get("/machines/github-runners", handleEffectRequest);

app.post("/machines/github-runners", handleEffectRequest);

app.get("/machines/:id/access", handleEffectRequest);

app.post("/machines/workspace", handleEffectRequest);

app.delete("/machines/:id/workspace", handleEffectRequest);

app.delete("/machines/:id", handleEffectRequest);

app.post("/agents/grants", handleEffectRequest);

app.post("/agents/device/approve", handleEffectRequest);

app.get("/agents/grants/pending", handleEffectRequest);

app.get("/agents", handleEffectRequest);

app.put("/agents/:id/changes", handleEffectRequest);

app.delete("/agents/:id", handleEffectRequest);

app.post("/feedback", handleEffectRequest);

// Settings → Telemetry: members look, owners and admins change it.
for (const path of ["/telemetry", "/log-bucket"]) {
  app.get(path, handleEffectRequest);
  app.on(["PUT", "DELETE"], path, handleEffectRequest);
  app.post(`${path}/test`, handleEffectRequest);
}

// Operator admin over D1 (users, workspaces, runner prices): Access (above) and an operator
// session.
app.get("/admin/ai", handleEffectRequest);

app.put("/admin/ai", handleEffectRequest);

app.put("/admin/ai/workspaces/:id", handleEffectRequest);

app.post("/admin/ai/test", handleEffectRequest);

app.get("/admin/prices", handleEffectRequest);

app.post("/admin/prices/check", handleEffectRequest);

app.post("/admin/prices/:id/approve", handleEffectRequest);

app.post("/admin/prices/:id/dismiss", handleEffectRequest);

app.post("/admin/prices", handleEffectRequest);

app.delete("/admin/prices/:id", handleEffectRequest);

app.get("/admin/providers", handleEffectRequest);

app.put("/admin/providers/:id/workspace", handleEffectRequest);

app.post("/admin/providers", handleEffectRequest);

app.put("/admin/providers/:id", handleEffectRequest);

app.patch("/admin/providers/:id", handleEffectRequest);

app.delete("/admin/providers/:id", handleEffectRequest);

app.get("/admin/stripe", handleEffectRequest);

app.get("/admin/routing", handleEffectRequest);

app.get("/admin/users", handleEffectRequest);

app.patch("/admin/users/:id", handleEffectRequest);

app.delete("/admin/users/:id", handleEffectRequest);

app.delete("/admin/workspaces/:id", handleEffectRequest);

app.get("/admin/jobs", handleEffectRequest);

app.get("/admin/workspaces", handleEffectRequest);

app.notFound((c) => respondError(c, new AppError("NOT_FOUND")));

app.onError((error, c) => respondError(c, error));
