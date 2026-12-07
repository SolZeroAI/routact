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
import { requireAccess, requireOperator } from "./middleware/admin.ts";
import { d1Session } from "./middleware/d1-session.ts";
import { withCatalog } from "./providers/catalog/provider-catalog.ts";
import { attachSession } from "./middleware/session.ts";
import { authRoutes } from "./routes/auth.ts";
import { feedbackBodyLimit } from "./feedback/store.ts";
import { requireUser } from "./middleware/session.ts";
import { requireWorkspace } from "./middleware/workspace.ts";
import { requireManager } from "./auth/roles.ts";
import { handleEffectRequest } from "./effect/handler.ts";
import { requireMember } from "./routes/workspaces.ts";
import { requireMachine } from "./middleware/machine.ts";
import { asOwner } from "./routes/machines/machine-evaluations.ts";
import { connectMachine } from "./routes/machines/machine-token.ts";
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

// Operator admin: everything under /api/admin checks the Access JWT (docs/cloudflare-access.md).
// Webhook dead letters need no session or D1, so they work while D1 is down.
app.use("/admin/*", requireAccess);

app.get("/admin/webhooks/dead-letters", handleEffectRequest);

app.post("/admin/webhooks/dead-letters/replay", handleEffectRequest);

app.post("/admin/webhooks/dead-letters/:id/replay", handleEffectRequest);

app.delete("/admin/webhooks/dead-letters/:id", handleEffectRequest);

// Stripe's webhook: signed by Stripe, so no session; it opens D1 itself.
app.post("/stripe/webhook", handleEffectRequest);

// Everything below sees c.var.auth, c.var.user and c.var.session, and the provider list
// (withCatalog).
app.use("*", attachSession, d1Session, withCatalog);

app.route("/auth", authRoutes);

app.get("/me", requireUser, handleEffectRequest);

app.get("/me/notifications", requireUser, handleEffectRequest);

app.put("/me/notifications/:type", requireUser, handleEffectRequest);

app.post("/me/legal", requireUser, handleEffectRequest);

app.put("/me/time-zone", requireUser, handleEffectRequest);

app.put("/me/analytics", requireUser, handleEffectRequest);

app.get("/me/deletion", requireUser, handleEffectRequest);

app.delete("/me", requireUser, handleEffectRequest);

app.get("/flags", requireUser, requireWorkspace, handleEffectRequest);

app.get("/workspaces/current", requireUser, requireWorkspace, handleEffectRequest);

app.get("/workspaces/enterprises", requireUser, handleEffectRequest);

app.get("/workspaces/current/machine-counts", requireUser, requireWorkspace, handleEffectRequest);

app.get("/workspaces/current/setup", requireUser, requireWorkspace, handleEffectRequest);

app.get("/workspaces/:id/runner-order", requireUser, requireMember, handleEffectRequest);

app.put("/workspaces/:id/runner-order", requireUser, requireMember, handleEffectRequest);

app.delete("/workspaces/:id/runner-order", requireUser, requireMember, handleEffectRequest);

app.get("/workspaces/:id/provider-apps", requireUser, requireMember, handleEffectRequest);

app.get("/workspaces/:id/router-setup", requireUser, requireMember, handleEffectRequest);

app.get("/workspaces/:id/auto-jobs", requireUser, requireMember, handleEffectRequest);

app.put(
  "/workspaces/:id/auto-size",
  requireUser,
  requireMember,
  requireManager,
  handleEffectRequest,
);

app.put("/workspaces/:id/auto-jobs/:jobId", requireUser, requireMember, handleEffectRequest);

app.get("/workspaces/:id/repo-checks", requireUser, requireMember, handleEffectRequest);

app.get("/workspaces/:id/runner-group-check", requireUser, requireMember, handleEffectRequest);

app.put("/workspaces/:id/planned-sizes", requireUser, requireMember, handleEffectRequest);

app.get("/workspaces/:id/public-repos", requireUser, requireMember, handleEffectRequest);

app.get("/workspaces/:id/provider-health", requireUser, requireMember, handleEffectRequest);

app.get("/workspaces/:id/route-outcomes", requireUser, requireMember, handleEffectRequest);

app.get("/workspaces/:id/unroutable", requireUser, requireMember, handleEffectRequest);

app.put(
  "/workspaces/:id/provider-health",
  requireUser,
  requireMember,
  requireManager,
  handleEffectRequest,
);

app.get("/workspaces/:id/ai", requireUser, requireMember, handleEffectRequest);

app.put("/workspaces/:id/ai", requireUser, requireMember, requireManager, handleEffectRequest);

app.delete(
  "/workspaces/:id/ai/answers",
  requireUser,
  requireMember,
  requireManager,
  handleEffectRequest,
);

app.get("/workspaces/:id/retry-settings", requireUser, requireMember, handleEffectRequest);

app.put(
  "/workspaces/:id/retry-settings",
  requireUser,
  requireMember,
  requireManager,
  handleEffectRequest,
);

app.delete(
  "/workspaces/:id/provider-health/:key/:label",
  requireUser,
  requireMember,
  requireManager,
  handleEffectRequest,
);

app.get("/activity", requireUser, requireWorkspace, handleEffectRequest);

app.get("/activity/options", requireUser, requireWorkspace, handleEffectRequest);

app.get("/usage", requireUser, requireWorkspace, handleEffectRequest);

app.get("/usage/flow", requireUser, requireWorkspace, handleEffectRequest);

app.get("/usage/pull-requests", requireUser, requireWorkspace, handleEffectRequest);

app.get("/usage/breakdown", requireUser, requireWorkspace, handleEffectRequest);

app.get("/usage/checks", requireUser, requireWorkspace, handleEffectRequest);

app.get("/usage/actions", requireUser, requireWorkspace, handleEffectRequest);

app.post("/usage/actions/refresh", requireUser, requireWorkspace, handleEffectRequest);

app.get("/signals", requireUser, requireWorkspace, handleEffectRequest);

app.get("/signals/runs", requireUser, requireWorkspace, handleEffectRequest);

app.get("/job-times", requireUser, requireWorkspace, handleEffectRequest);

app.get("/job-times/runs", requireUser, requireWorkspace, handleEffectRequest);

app.get("/job-times/workflow", requireUser, requireWorkspace, handleEffectRequest);

app.get("/job-times/types", requireUser, requireWorkspace, handleEffectRequest);

app.get("/job-times/machines", requireUser, requireWorkspace, handleEffectRequest);

app.get("/job-times/runner", requireUser, requireWorkspace, handleEffectRequest);

app.get("/runs", requireUser, requireWorkspace, handleEffectRequest);

app.get("/runs/filters", requireUser, requireWorkspace, handleEffectRequest);

app.get("/runs/live", requireUser, requireWorkspace, handleEffectRequest);

app.get("/runs/jobs", requireUser, requireWorkspace, handleEffectRequest);

app.get("/runs/jobs/:jobId/steps", requireUser, requireWorkspace, handleEffectRequest);

app.get("/runs/jobs/:jobId/failure", requireUser, requireWorkspace, handleEffectRequest);

app.get(
  "/runs/:repositoryId/:runId/:runAttempt/jobs",
  requireUser,
  requireWorkspace,
  handleEffectRequest,
);

app.get(
  "/runs/:repositoryId/:runId/:runAttempt/failures",
  requireUser,
  requireWorkspace,
  handleEffectRequest,
);

app.get("/providers/catalog", requireUser, handleEffectRequest);

app.get("/providers/connections", requireUser, requireWorkspace, handleEffectRequest);

app.get("/providers/blacksmith/minutes", requireUser, requireWorkspace, handleEffectRequest);

app.get("/providers/checklane/minutes", requireUser, requireWorkspace, handleEffectRequest);

app.get("/providers/groundbox/minutes", requireUser, requireWorkspace, handleEffectRequest);

app.get("/providers/spend", requireUser, requireWorkspace, handleEffectRequest);

app.get("/providers/boat/readiness", requireUser, requireWorkspace, handleEffectRequest);

app.get(
  "/providers/boat/connect",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.get(
  "/providers/boat/callback",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.get(
  "/providers/groundbox/connect",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.get(
  "/providers/groundbox/callback",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.put(
  "/providers/:provider/connection",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.post(
  "/providers/:provider/connection/test",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.delete(
  "/providers/:provider/connection",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.get("/providers", requireUser, requireWorkspace, handleEffectRequest);

app.get("/providers/:provider/trends", requireUser, requireWorkspace, handleEffectRequest);

app.get("/providers/:provider", requireUser, requireWorkspace, handleEffectRequest);

app.get("/provider-account", requireUser, requireWorkspace, handleEffectRequest);

app.put("/provider-account", requireUser, requireWorkspace, requireManager, handleEffectRequest);

app.post(
  "/provider-account/hide",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.post(
  "/provider-account/check",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.get("/evaluations/workflows", requireUser, requireWorkspace, handleEffectRequest);

app.get("/evaluations/history", requireUser, requireWorkspace, handleEffectRequest);

app.get("/evaluations/providers", requireUser, requireWorkspace, handleEffectRequest);

app.get("/evaluations/provider-app", requireUser, requireWorkspace, handleEffectRequest);

app.get("/evaluations/recent", requireUser, requireWorkspace, handleEffectRequest);

app.get("/evaluations", requireUser, requireWorkspace, handleEffectRequest);

app.post("/evaluations", requireUser, requireWorkspace, requireManager, handleEffectRequest);

app.get("/evaluations/:id", requireUser, requireWorkspace, handleEffectRequest);

app.get("/evaluations/:id/jobs/:jobId/failure", requireUser, requireWorkspace, handleEffectRequest);

app.post(
  "/evaluations/:id/retry",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.post(
  "/evaluations/:id/cancel",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.get("/github/install", requireUser, handleEffectRequest);

app.get("/github/signup", handleEffectRequest);

app.get("/github/setup", handleEffectRequest);

app.get("/github/installations/:id/rate-limit", requireUser, requireWorkspace, handleEffectRequest);

app.get("/machines/me/evaluations/workflows", requireMachine, asOwner, handleEffectRequest);

app.get("/machines/me/evaluations/history", requireMachine, asOwner, handleEffectRequest);

app.get("/machines/me/evaluations/providers", requireMachine, asOwner, handleEffectRequest);

app.get("/machines/me/evaluations/provider-app", requireMachine, asOwner, handleEffectRequest);

app.get("/machines/me/evaluations/recent", requireMachine, asOwner, handleEffectRequest);

app.get("/machines/me/evaluations", requireMachine, asOwner, handleEffectRequest);

app.post("/machines/me/evaluations", requireMachine, asOwner, requireManager, handleEffectRequest);

app.get("/machines/me/evaluations/:id", requireMachine, asOwner, handleEffectRequest);

app.get(
  "/machines/me/evaluations/:id/jobs/:jobId/failure",
  requireMachine,
  asOwner,
  handleEffectRequest,
);

app.post(
  "/machines/me/evaluations/:id/retry",
  requireMachine,
  asOwner,
  requireManager,
  handleEffectRequest,
);

app.post(
  "/machines/me/evaluations/:id/cancel",
  requireMachine,
  asOwner,
  requireManager,
  handleEffectRequest,
);

app.get("/machines/device", requireUser, handleEffectRequest);

app.post("/machines/deny", requireUser, handleEffectRequest);

app.post("/machines/approve", requireUser, handleEffectRequest);

app.post("/machines/claim", requireUser, handleEffectRequest);

app.get("/machines/connect", requireMachine, connectMachine);

app.get("/machines/me", requireMachine, handleEffectRequest);

app.post("/machines/me/feedback", requireMachine, feedbackBodyLimit, handleEffectRequest);

app.put("/machines/me/sharing", requireMachine, handleEffectRequest);

app.get("/machines/me/jobs", requireMachine, handleEffectRequest);

app.get("/machines/me/jobs/:jobId", requireMachine, handleEffectRequest);

app.get("/machines/me/jobs/:jobId/failure", requireMachine, handleEffectRequest);

app.get("/machines/me/workspaces", requireMachine, handleEffectRequest);

app.put("/machines/me/workspaces/:workspaceId", requireMachine, handleEffectRequest);

app.delete("/machines/me/workspaces/:workspaceId", requireMachine, handleEffectRequest);

app.put("/machines/me/providers/:provider/connection", requireMachine, handleEffectRequest);

app.post("/machines/me/:action{pause|resume}", requireMachine, handleEffectRequest);

app.post("/machines/:id/:action{pause|resume}", requireUser, requireWorkspace, handleEffectRequest);

app.delete("/machines/:id/health", requireUser, requireWorkspace, handleEffectRequest);

app.put("/machines/:id/sharing", requireUser, requireWorkspace, handleEffectRequest);

app.get("/machines/mine", requireUser, handleEffectRequest);

app.get("/machines", requireUser, requireWorkspace, handleEffectRequest);

app.get(
  "/machines/github-runners",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.post(
  "/machines/github-runners",
  requireUser,
  requireWorkspace,
  requireManager,
  handleEffectRequest,
);

app.get("/machines/:id/access", requireUser, requireWorkspace, handleEffectRequest);

app.post("/machines/workspace", requireUser, requireWorkspace, handleEffectRequest);

app.delete("/machines/:id/workspace", requireUser, requireWorkspace, handleEffectRequest);

app.delete("/machines/:id", requireUser, requireWorkspace, handleEffectRequest);

app.post("/agents/grants", requireUser, handleEffectRequest);

app.post("/agents/device/approve", requireUser, handleEffectRequest);

app.get("/agents/grants/pending", requireUser, handleEffectRequest);

app.get("/agents", requireUser, requireWorkspace, handleEffectRequest);

app.put("/agents/:id/changes", requireUser, requireWorkspace, handleEffectRequest);

app.delete("/agents/:id", requireUser, requireWorkspace, handleEffectRequest);

app.post("/feedback", feedbackBodyLimit, requireUser, handleEffectRequest);

// Settings → Telemetry: members look, owners and admins change it.
for (const path of ["/telemetry", "/log-bucket"]) {
  app.get(path, requireUser, requireWorkspace, handleEffectRequest);
  app.on(
    ["PUT", "DELETE"],
    path,
    requireUser,
    requireWorkspace,
    requireManager,
    handleEffectRequest,
  );
  app.post(`${path}/test`, requireUser, requireWorkspace, requireManager, handleEffectRequest);
}

// Operator admin over D1 (users, workspaces, runner prices): Access (above) and an operator
// session.
app.get("/admin/ai", requireUser, requireOperator, handleEffectRequest);

app.put("/admin/ai", requireUser, requireOperator, handleEffectRequest);

app.put("/admin/ai/workspaces/:id", requireUser, requireOperator, handleEffectRequest);

app.post("/admin/ai/test", requireUser, requireOperator, handleEffectRequest);

app.get("/admin/prices", requireUser, requireOperator, handleEffectRequest);

app.post("/admin/prices/check", requireUser, requireOperator, handleEffectRequest);

app.post("/admin/prices/:id/approve", requireUser, requireOperator, handleEffectRequest);

app.post("/admin/prices/:id/dismiss", requireUser, requireOperator, handleEffectRequest);

app.post("/admin/prices", requireUser, requireOperator, handleEffectRequest);

app.delete("/admin/prices/:id", requireUser, requireOperator, handleEffectRequest);

app.get("/admin/providers", requireUser, requireOperator, handleEffectRequest);

app.put("/admin/providers/:id/workspace", requireUser, requireOperator, handleEffectRequest);

app.post("/admin/providers", requireUser, requireOperator, handleEffectRequest);

app.put("/admin/providers/:id", requireUser, requireOperator, handleEffectRequest);

app.patch("/admin/providers/:id", requireUser, requireOperator, handleEffectRequest);

app.delete("/admin/providers/:id", requireUser, requireOperator, handleEffectRequest);

app.get("/admin/stripe", requireUser, requireOperator, handleEffectRequest);

app.get("/admin/routing", requireUser, requireOperator, handleEffectRequest);

app.get("/admin/users", requireUser, requireOperator, handleEffectRequest);

app.patch("/admin/users/:id", requireUser, requireOperator, handleEffectRequest);

app.delete("/admin/users/:id", requireUser, requireOperator, handleEffectRequest);

app.delete("/admin/workspaces/:id", requireUser, requireOperator, handleEffectRequest);

app.get("/admin/jobs", requireUser, requireOperator, handleEffectRequest);

app.get("/admin/workspaces", requireUser, requireOperator, handleEffectRequest);

app.notFound((c) => respondError(c, new AppError("NOT_FOUND")));

app.onError((error, c) => respondError(c, error));
