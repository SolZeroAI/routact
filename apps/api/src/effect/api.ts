import {
  AccessMiddleware,
  SessionMiddleware,
  UserMiddleware,
  WorkspaceMiddleware,
  MemberMiddleware,
  ManagerMiddleware,
  OperatorMiddleware,
  MachineMiddleware,
  OwnerMiddleware,
  FeedbackLimitMiddleware,
} from "./middleware-tags.ts";
/**
 * The API's Effect HttpApi. Route modules move here from Hono one group at a time
 * (docs/routact-migration.md); app.ts hands each moved path to this API's web handler.
 */
import * as Schema from "effect/Schema";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

const Health = Schema.Struct({ ok: Schema.Literal(true) });

/** GET /api/health: public, with no auth or D1, so it answers while either is down. */
export class HealthGroup extends HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("get", "/api/health", { success: Health }),
) {}

const UpstreamStatusSchema = Schema.Struct({
  name: Schema.String,
  state: Schema.Literals(["degraded", "downtime"]),
});

export type UpstreamStatus = typeof UpstreamStatusSchema.Type;

/**
 * What GET /api/status answers. `state` is null when the status page couldn't be read. Better
 * Stack leaves third-party rows out of the page's overall state, so `state` is the service's own
 * and `upstream` lists the vendors with trouble, worst first.
 */
export const ServiceStatus = Schema.Struct({
  state: Schema.NullOr(Schema.Literals(["operational", "degraded", "downtime", "maintenance"])),
  incident: Schema.NullOr(Schema.String),
  upstream: Schema.Array(UpstreamStatusSchema),
});

export type ServiceStatus = typeof ServiceStatus.Type;

/** GET /api/status: public, cached for a minute, readable from any origin. */
export class StatusGroup extends HttpApiGroup.make("status").add(
  HttpApiEndpoint.get("get", "/api/status", { success: ServiceStatus }),
) {}

/**
 * GET /api/flags: every flag's value for the signed-in user in their active workspace. Hono's
 * requireUser and requireWorkspace still run first (app.ts).
 */
export class FlagsGroup extends HttpApiGroup.make("flags").add(
  HttpApiEndpoint.get("get", "/api/flags", {
    success: Schema.Record(Schema.String, Schema.Boolean),
  })
    .middleware(WorkspaceMiddleware)
    .middleware(UserMiddleware)
    .middleware(SessionMiddleware),
) {}

/** A JSON answer typed by the shared route handler that makes it (src/routes). */
const Json = Schema.Unknown;

/** The settings views and results, typed by their own modules (src/telemetry). */
const Settings = Schema.Unknown;

/**
 * Settings → Telemetry: the OTLP endpoint (/api/telemetry) and the job log bucket
 * (/api/log-bucket). Bodies are checked in the handlers, so a bad one answers with its own
 * @kinhin-relay/errors code and message.
 */
export class TelemetryGroup extends HttpApiGroup.make("telemetry")
  .add(
    HttpApiEndpoint.get("get", "/api/telemetry", { success: Settings })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("save", "/api/telemetry", { success: Settings })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/api/telemetry", { success: Settings })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("test", "/api/telemetry/test", { success: Settings })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("getBucket", "/api/log-bucket", { success: Settings })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("saveBucket", "/api/log-bucket", { success: Settings })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteBucket", "/api/log-bucket", { success: Settings })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("testBucket", "/api/log-bucket/test", { success: Settings })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

/**
 * POST /api/feedback: a person's message from the dashboard, or an agent's report from the MCP
 * server's send_feedback tool. Answers 201 with the stored id and how many secret-like values were
 * redacted. Hono's body limit and requireUser still run first (app.ts).
 */
export class FeedbackGroup extends HttpApiGroup.make("feedback").add(
  HttpApiEndpoint.post("send", "/api/feedback", { success: Schema.Unknown })
    .middleware(UserMiddleware)
    .middleware(FeedbackLimitMiddleware)
    .middleware(SessionMiddleware),
) {}

export class ActivityGroup extends HttpApiGroup.make("activity")
  .add(
    HttpApiEndpoint.get("list", "/api/activity", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("options", "/api/activity/options", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class UsageGroup extends HttpApiGroup.make("usage")
  .add(
    HttpApiEndpoint.get("list", "/api/usage", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("flow", "/api/usage/flow", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("pullRequests", "/api/usage/pull-requests", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("breakdown", "/api/usage/breakdown", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("checks", "/api/usage/checks", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("actions", "/api/usage/actions", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postActionsRefresh", "/api/usage/actions/refresh", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class JobTimesGroup extends HttpApiGroup.make("jobTimes")
  .add(
    HttpApiEndpoint.get("list", "/api/job-times", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("runs", "/api/job-times/runs", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("workflow", "/api/job-times/workflow", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("types", "/api/job-times/types", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("machines", "/api/job-times/machines", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("runner", "/api/job-times/runner", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class SignalsGroup extends HttpApiGroup.make("signals")
  .add(
    HttpApiEndpoint.get("list", "/api/signals", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("runs", "/api/signals/runs", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class RunsGroup extends HttpApiGroup.make("runs")
  .add(
    HttpApiEndpoint.get("list", "/api/runs", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("filters", "/api/runs/filters", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("live", "/api/runs/live", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("jobs", "/api/runs/jobs", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("jobsSteps", "/api/runs/jobs/:jobId/steps", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("jobsFailure", "/api/runs/jobs/:jobId/failure", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("attemptJobs", "/api/runs/:repositoryId/:runId/:runAttempt/jobs", {
      success: Json,
    })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("attemptFailures", "/api/runs/:repositoryId/:runId/:runAttempt/failures", {
      success: Json,
    })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class MeGroup extends HttpApiGroup.make("me")
  .add(
    HttpApiEndpoint.get("get", "/api/me", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("notifications", "/api/me/notifications", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putNotificationsType", "/api/me/notifications/:type", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postLegal", "/api/me/legal", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putTimeZone", "/api/me/time-zone", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putAnalytics", "/api/me/analytics", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("deletion", "/api/me/deletion", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("delete", "/api/me", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class GitHubGroup extends HttpApiGroup.make("github")
  .add(
    HttpApiEndpoint.get("install", "/api/github/install", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("signup", "/api/github/signup", { success: Json }).middleware(
      SessionMiddleware,
    ),
  )
  .add(
    HttpApiEndpoint.get("setup", "/api/github/setup", { success: Json }).middleware(
      SessionMiddleware,
    ),
  )
  .add(
    HttpApiEndpoint.get("installationsRateLimit", "/api/github/installations/:id/rate-limit", {
      success: Json,
    })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class AgentsGroup extends HttpApiGroup.make("agents")
  .add(
    HttpApiEndpoint.post("postGrants", "/api/agents/grants", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postDeviceApprove", "/api/agents/device/approve", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("grantsPending", "/api/agents/grants/pending", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("list", "/api/agents", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putByIdChanges", "/api/agents/:id/changes", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteById", "/api/agents/:id", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class AdminWebhooksGroup extends HttpApiGroup.make("adminWebhooks")
  .add(
    HttpApiEndpoint.get("deadLetters", "/api/admin/webhooks/dead-letters", {
      success: Json,
    }).middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postDeadLettersReplay", "/api/admin/webhooks/dead-letters/replay", {
      success: Json,
    }).middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.post(
      "postDeadLettersByIdReplay",
      "/api/admin/webhooks/dead-letters/:id/replay",
      { success: Json },
    ).middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteDeadLettersById", "/api/admin/webhooks/dead-letters/:id", {
      success: Json,
    }).middleware(AccessMiddleware),
  ) {}

export class WorkspacesGroup extends HttpApiGroup.make("workspaces")
  .add(
    HttpApiEndpoint.get("current", "/api/workspaces/current", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("enterprises", "/api/workspaces/enterprises", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("currentMachineCounts", "/api/workspaces/current/machine-counts", {
      success: Json,
    })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("currentSetup", "/api/workspaces/current/setup", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdRunnerOrder", "/api/workspaces/:id/runner-order", { success: Json })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putByIdRunnerOrder", "/api/workspaces/:id/runner-order", {
      success: Json,
    })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteByIdRunnerOrder", "/api/workspaces/:id/runner-order", {
      success: Json,
    })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdProviderApps", "/api/workspaces/:id/provider-apps", { success: Json })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdRouterSetup", "/api/workspaces/:id/router-setup", { success: Json })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdAutoJobs", "/api/workspaces/:id/auto-jobs", { success: Json })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putByIdAutoSize", "/api/workspaces/:id/auto-size", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putByIdAutoJobsByJobId", "/api/workspaces/:id/auto-jobs/:jobId", {
      success: Json,
    })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdRepoChecks", "/api/workspaces/:id/repo-checks", { success: Json })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdRunnerGroupCheck", "/api/workspaces/:id/runner-group-check", {
      success: Json,
    })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putByIdPlannedSizes", "/api/workspaces/:id/planned-sizes", {
      success: Json,
    })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdPublicRepos", "/api/workspaces/:id/public-repos", { success: Json })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdProviderHealth", "/api/workspaces/:id/provider-health", {
      success: Json,
    })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdRouteOutcomes", "/api/workspaces/:id/route-outcomes", {
      success: Json,
    })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdUnroutable", "/api/workspaces/:id/unroutable", { success: Json })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putByIdProviderHealth", "/api/workspaces/:id/provider-health", {
      success: Json,
    })
      .middleware(ManagerMiddleware)
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdAi", "/api/workspaces/:id/ai", { success: Json })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putByIdAi", "/api/workspaces/:id/ai", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteByIdAiAnswers", "/api/workspaces/:id/ai/answers", {
      success: Json,
    })
      .middleware(ManagerMiddleware)
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdRetrySettings", "/api/workspaces/:id/retry-settings", {
      success: Json,
    })
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putByIdRetrySettings", "/api/workspaces/:id/retry-settings", {
      success: Json,
    })
      .middleware(ManagerMiddleware)
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.delete(
      "deleteByIdProviderHealthByKeyByLabel",
      "/api/workspaces/:id/provider-health/:key/:label",
      { success: Json },
    )
      .middleware(ManagerMiddleware)
      .middleware(MemberMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class EvaluationsGroup extends HttpApiGroup.make("evaluations")
  .add(
    HttpApiEndpoint.get("workflows", "/api/evaluations/workflows", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("history", "/api/evaluations/history", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("providers", "/api/evaluations/providers", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("providerApp", "/api/evaluations/provider-app", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("recent", "/api/evaluations/recent", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("list", "/api/evaluations", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postList", "/api/evaluations", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byId", "/api/evaluations/:id", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdJobsByJobIdFailure", "/api/evaluations/:id/jobs/:jobId/failure", {
      success: Json,
    })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postByIdRetry", "/api/evaluations/:id/retry", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postByIdCancel", "/api/evaluations/:id/cancel", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class MachineEvaluationsGroup extends HttpApiGroup.make("machineEvaluations")
  .add(
    HttpApiEndpoint.get("workflows", "/api/machines/me/evaluations/workflows", { success: Json })
      .middleware(OwnerMiddleware)
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("history", "/api/machines/me/evaluations/history", { success: Json })
      .middleware(OwnerMiddleware)
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("providers", "/api/machines/me/evaluations/providers", { success: Json })
      .middleware(OwnerMiddleware)
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("providerApp", "/api/machines/me/evaluations/provider-app", {
      success: Json,
    })
      .middleware(OwnerMiddleware)
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("recent", "/api/machines/me/evaluations/recent", { success: Json })
      .middleware(OwnerMiddleware)
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("list", "/api/machines/me/evaluations", { success: Json })
      .middleware(OwnerMiddleware)
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postList", "/api/machines/me/evaluations", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(OwnerMiddleware)
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byId", "/api/machines/me/evaluations/:id", { success: Json })
      .middleware(OwnerMiddleware)
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get(
      "byIdJobsByJobIdFailure",
      "/api/machines/me/evaluations/:id/jobs/:jobId/failure",
      { success: Json },
    )
      .middleware(OwnerMiddleware)
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postByIdRetry", "/api/machines/me/evaluations/:id/retry", {
      success: Json,
    })
      .middleware(ManagerMiddleware)
      .middleware(OwnerMiddleware)
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postByIdCancel", "/api/machines/me/evaluations/:id/cancel", {
      success: Json,
    })
      .middleware(ManagerMiddleware)
      .middleware(OwnerMiddleware)
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class EnrollGroup extends HttpApiGroup.make("enroll")
  .add(
    HttpApiEndpoint.get("device", "/api/machines/device", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postDeny", "/api/machines/deny", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postApprove", "/api/machines/approve", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postClaim", "/api/machines/claim", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class MachinesGroup extends HttpApiGroup.make("machines")
  .add(
    HttpApiEndpoint.post("postByIdByAction", "/api/machines/:id/:action", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteByIdHealth", "/api/machines/:id/health", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putByIdSharing", "/api/machines/:id/sharing", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("mine", "/api/machines/mine", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("list", "/api/machines", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("githubRunners", "/api/machines/github-runners", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postGithubRunners", "/api/machines/github-runners", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byIdAccess", "/api/machines/:id/access", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postWorkspace", "/api/machines/workspace", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteByIdWorkspace", "/api/machines/:id/workspace", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteById", "/api/machines/:id", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class MachineTokenGroup extends HttpApiGroup.make("machineToken")
  .add(
    HttpApiEndpoint.get("connect", "/api/machines/connect", { success: Json })
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("me", "/api/machines/me", { success: Json })
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postMeFeedback", "/api/machines/me/feedback", { success: Json })
      .middleware(FeedbackLimitMiddleware)
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putMeSharing", "/api/machines/me/sharing", { success: Json })
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("meJobs", "/api/machines/me/jobs", { success: Json })
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("meJobsByJobId", "/api/machines/me/jobs/:jobId", { success: Json })
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("meJobsByJobIdFailure", "/api/machines/me/jobs/:jobId/failure", {
      success: Json,
    })
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("meWorkspaces", "/api/machines/me/workspaces", { success: Json })
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put(
      "putMeWorkspacesByWorkspaceId",
      "/api/machines/me/workspaces/:workspaceId",
      { success: Json },
    )
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.delete(
      "deleteMeWorkspacesByWorkspaceId",
      "/api/machines/me/workspaces/:workspaceId",
      { success: Json },
    )
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put(
      "putMeProvidersByProviderConnection",
      "/api/machines/me/providers/:provider/connection",
      { success: Json },
    )
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postMeByAction", "/api/machines/me/:action", { success: Json })
      .middleware(MachineMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class ProvidersGroup extends HttpApiGroup.make("providers")
  .add(
    HttpApiEndpoint.get("catalog", "/api/providers/catalog", { success: Json })
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("connections", "/api/providers/connections", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("blacksmithMinutes", "/api/providers/blacksmith/minutes", {
      success: Json,
    })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("checklaneMinutes", "/api/providers/checklane/minutes", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("groundboxMinutes", "/api/providers/groundbox/minutes", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("spend", "/api/providers/spend", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("boatReadiness", "/api/providers/boat/readiness", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("boatConnect", "/api/providers/boat/connect", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("boatCallback", "/api/providers/boat/callback", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("groundboxConnect", "/api/providers/groundbox/connect", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("groundboxCallback", "/api/providers/groundbox/callback", {
      success: Json,
    })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putByProviderConnection", "/api/providers/:provider/connection", {
      success: Json,
    })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post(
      "postByProviderConnectionTest",
      "/api/providers/:provider/connection/test",
      { success: Json },
    )
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteByProviderConnection", "/api/providers/:provider/connection", {
      success: Json,
    })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("list", "/api/providers", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byProviderTrends", "/api/providers/:provider/trends", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.get("byProvider", "/api/providers/:provider", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class ProviderAccountGroup extends HttpApiGroup.make("providerAccount")
  .add(
    HttpApiEndpoint.get("list", "/api/provider-account", { success: Json })
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putList", "/api/provider-account", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postHide", "/api/provider-account/hide", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postCheck", "/api/provider-account/check", { success: Json })
      .middleware(ManagerMiddleware)
      .middleware(WorkspaceMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware),
  ) {}

export class StripeGroup extends HttpApiGroup.make("stripe").add(
  HttpApiEndpoint.post("postWebhook", "/api/stripe/webhook", { success: Json }),
) {}

export class UnsubscribeGroup extends HttpApiGroup.make("unsubscribe")
  .add(HttpApiEndpoint.get("byToken", "/api/unsubscribe/:token", { success: Json }))
  .add(HttpApiEndpoint.post("postByToken", "/api/unsubscribe/:token", { success: Json })) {}

export class AdminAiGroup extends HttpApiGroup.make("adminAi")
  .add(
    HttpApiEndpoint.get("list", "/api/admin/ai", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putList", "/api/admin/ai", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putWorkspacesById", "/api/admin/ai/workspaces/:id", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postTest", "/api/admin/ai/test", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  ) {}

export class AdminPricesGroup extends HttpApiGroup.make("adminPrices")
  .add(
    HttpApiEndpoint.get("list", "/api/admin/prices", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postCheck", "/api/admin/prices/check", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postByIdApprove", "/api/admin/prices/:id/approve", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postByIdDismiss", "/api/admin/prices/:id/dismiss", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postList", "/api/admin/prices", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteById", "/api/admin/prices/:id", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  ) {}

export class AdminStripeGroup extends HttpApiGroup.make("adminStripe").add(
  HttpApiEndpoint.get("list", "/api/admin/stripe", { success: Json })
    .middleware(OperatorMiddleware)
    .middleware(UserMiddleware)
    .middleware(SessionMiddleware)
    .middleware(AccessMiddleware),
) {}

export class AdminGroup extends HttpApiGroup.make("admin")
  .add(
    HttpApiEndpoint.get("routing", "/api/admin/routing", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.get("users", "/api/admin/users", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.patch("patchUsersById", "/api/admin/users/:id", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteUsersById", "/api/admin/users/:id", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteWorkspacesById", "/api/admin/workspaces/:id", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.get("jobs", "/api/admin/jobs", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.get("workspaces", "/api/admin/workspaces", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  ) {}

export class AdminProvidersGroup extends HttpApiGroup.make("adminProviders")
  .add(
    HttpApiEndpoint.get("list", "/api/admin/providers", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putByIdWorkspace", "/api/admin/providers/:id/workspace", {
      success: Json,
    })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.post("postList", "/api/admin/providers", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.put("putById", "/api/admin/providers/:id", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.patch("patchById", "/api/admin/providers/:id", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  )
  .add(
    HttpApiEndpoint.delete("deleteById", "/api/admin/providers/:id", { success: Json })
      .middleware(OperatorMiddleware)
      .middleware(UserMiddleware)
      .middleware(SessionMiddleware)
      .middleware(AccessMiddleware),
  ) {}

export class RoutactApi extends HttpApi.make("routact")
  .add(HealthGroup)
  .add(StatusGroup)
  .add(FlagsGroup)
  .add(TelemetryGroup)
  .add(FeedbackGroup)
  .add(ActivityGroup)
  .add(UsageGroup)
  .add(JobTimesGroup)
  .add(SignalsGroup)
  .add(RunsGroup)
  .add(MeGroup)
  .add(GitHubGroup)
  .add(AgentsGroup)
  .add(AdminWebhooksGroup)
  .add(WorkspacesGroup)
  .add(EvaluationsGroup)
  .add(MachineEvaluationsGroup)
  .add(EnrollGroup)
  .add(MachinesGroup)
  .add(MachineTokenGroup)
  .add(ProvidersGroup)
  .add(ProviderAccountGroup)
  .add(StripeGroup)
  .add(UnsubscribeGroup)
  .add(AdminAiGroup)
  .add(AdminPricesGroup)
  .add(AdminStripeGroup)
  .add(AdminGroup)
  .add(AdminProvidersGroup) {}
