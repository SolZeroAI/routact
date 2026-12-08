import { HttpApiBuilder } from "effect/http-api";
import { workspaceRoutes } from "../routes/workspaces.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// Workspace settings and setup: the current workspace, runner order, auto-sizing, provider health, AI and retry settings. The shared handlers in src/routes/workspaces.ts; the session, membership and role middleware run first in app.ts.

export const WorkspacesLive = HttpApiBuilder.group(KinhinRelayApi, "workspaces", (handlers) =>
  handlers
    .handle("current", fromRoute("workspaces.current", workspaceRoutes.current))
    .handle("enterprises", fromRoute("workspaces.enterprises", workspaceRoutes.enterprises))
    .handle(
      "currentMachineCounts",
      fromRoute("workspaces.currentMachineCounts", workspaceRoutes.currentMachineCounts),
    )
    .handle("currentSetup", fromRoute("workspaces.currentSetup", workspaceRoutes.currentSetup))
    .handle(
      "byIdRunnerOrder",
      fromRoute("workspaces.byIdRunnerOrder", workspaceRoutes.byIdRunnerOrder),
    )
    .handle(
      "putByIdRunnerOrder",
      fromRoute("workspaces.putByIdRunnerOrder", workspaceRoutes.putByIdRunnerOrder),
    )
    .handle(
      "deleteByIdRunnerOrder",
      fromRoute("workspaces.deleteByIdRunnerOrder", workspaceRoutes.deleteByIdRunnerOrder),
    )
    .handle(
      "byIdProviderApps",
      fromRoute("workspaces.byIdProviderApps", workspaceRoutes.byIdProviderApps),
    )
    .handle(
      "byIdRouterSetup",
      fromRoute("workspaces.byIdRouterSetup", workspaceRoutes.byIdRouterSetup),
    )
    .handle("byIdAutoJobs", fromRoute("workspaces.byIdAutoJobs", workspaceRoutes.byIdAutoJobs))
    .handle(
      "putByIdAutoSize",
      fromRoute("workspaces.putByIdAutoSize", workspaceRoutes.putByIdAutoSize),
    )
    .handle(
      "putByIdAutoJobsByJobId",
      fromRoute("workspaces.putByIdAutoJobsByJobId", workspaceRoutes.putByIdAutoJobsByJobId),
    )
    .handle(
      "byIdRepoChecks",
      fromRoute("workspaces.byIdRepoChecks", workspaceRoutes.byIdRepoChecks),
    )
    .handle(
      "byIdRunnerGroupCheck",
      fromRoute("workspaces.byIdRunnerGroupCheck", workspaceRoutes.byIdRunnerGroupCheck),
    )
    .handle(
      "putByIdPlannedSizes",
      fromRoute("workspaces.putByIdPlannedSizes", workspaceRoutes.putByIdPlannedSizes),
    )
    .handle(
      "byIdPublicRepos",
      fromRoute("workspaces.byIdPublicRepos", workspaceRoutes.byIdPublicRepos),
    )
    .handle(
      "byIdProviderHealth",
      fromRoute("workspaces.byIdProviderHealth", workspaceRoutes.byIdProviderHealth),
    )
    .handle(
      "byIdRouteOutcomes",
      fromRoute("workspaces.byIdRouteOutcomes", workspaceRoutes.byIdRouteOutcomes),
    )
    .handle(
      "byIdUnroutable",
      fromRoute("workspaces.byIdUnroutable", workspaceRoutes.byIdUnroutable),
    )
    .handle(
      "putByIdProviderHealth",
      fromRoute("workspaces.putByIdProviderHealth", workspaceRoutes.putByIdProviderHealth),
    )
    .handle("byIdAi", fromRoute("workspaces.byIdAi", workspaceRoutes.byIdAi))
    .handle("putByIdAi", fromRoute("workspaces.putByIdAi", workspaceRoutes.putByIdAi))
    .handle(
      "deleteByIdAiAnswers",
      fromRoute("workspaces.deleteByIdAiAnswers", workspaceRoutes.deleteByIdAiAnswers),
    )
    .handle(
      "byIdRetrySettings",
      fromRoute("workspaces.byIdRetrySettings", workspaceRoutes.byIdRetrySettings),
    )
    .handle(
      "putByIdRetrySettings",
      fromRoute("workspaces.putByIdRetrySettings", workspaceRoutes.putByIdRetrySettings),
    )
    .handle(
      "deleteByIdProviderHealthByKeyByLabel",
      fromRoute(
        "workspaces.deleteByIdProviderHealthByKeyByLabel",
        workspaceRoutes.deleteByIdProviderHealthByKeyByLabel,
      ),
    ),
);
