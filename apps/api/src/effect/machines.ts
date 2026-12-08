import { HttpApiBuilder } from "effect/http-api";
import { enrollRoutes } from "../routes/machines/enroll.ts";
import { machineRoutes } from "../routes/machines/index.ts";
import { KinhinRelayApi } from "./api.ts";
import { machineTokenRoutes } from "../routes/machines/machine-token.ts";
import { fromMachineRoute, fromRoute } from "./request.ts";

// Machines: enrolling with a device code, the dashboard's machine list and controls, and GitHub's self-hosted runners. The shared handlers are in src/routes/machines.

export const EnrollLive = HttpApiBuilder.group(KinhinRelayApi, "enroll", (handlers) =>
  handlers
    .handle("device", fromRoute("enroll.device", enrollRoutes.device))
    .handle("postDeny", fromRoute("enroll.postDeny", enrollRoutes.postDeny))
    .handle("postApprove", fromRoute("enroll.postApprove", enrollRoutes.postApprove))
    .handle("postClaim", fromRoute("enroll.postClaim", enrollRoutes.postClaim)),
);

export const MachinesLive = HttpApiBuilder.group(KinhinRelayApi, "machines", (handlers) =>
  handlers
    .handle(
      "postByIdByAction",
      fromRoute("machines.postByIdByAction", machineRoutes.postByIdByAction),
    )
    .handle(
      "deleteByIdHealth",
      fromRoute("machines.deleteByIdHealth", machineRoutes.deleteByIdHealth),
    )
    .handle("putByIdSharing", fromRoute("machines.putByIdSharing", machineRoutes.putByIdSharing))
    .handle("mine", fromRoute("machines.mine", machineRoutes.mine))
    .handle("list", fromRoute("machines.list", machineRoutes.list))
    .handle("githubRunners", fromRoute("machines.githubRunners", machineRoutes.githubRunners))
    .handle(
      "postGithubRunners",
      fromRoute("machines.postGithubRunners", machineRoutes.postGithubRunners),
    )
    .handle("byIdAccess", fromRoute("machines.byIdAccess", machineRoutes.byIdAccess))
    .handle("postWorkspace", fromRoute("machines.postWorkspace", machineRoutes.postWorkspace))
    .handle(
      "deleteByIdWorkspace",
      fromRoute("machines.deleteByIdWorkspace", machineRoutes.deleteByIdWorkspace),
    )
    .handle("deleteById", fromRoute("machines.deleteById", machineRoutes.deleteById)),
);

// The routes a machine calls as itself with its token (kinhin-relay and Kinhin Relay for Mac). MachineMiddleware runs first (api.ts); the WebSocket upgrade (/api/machines/connect) answers with the Durable Object's 101.

export const MachineTokenLive = HttpApiBuilder.group(KinhinRelayApi, "machineToken", (handlers) =>
  handlers
    .handle("connect", fromMachineRoute("machineToken.connect", machineTokenRoutes.connect))
    .handle("me", fromMachineRoute("machineToken.me", machineTokenRoutes.me))
    .handle(
      "postMeFeedback",
      fromMachineRoute("machineToken.postMeFeedback", machineTokenRoutes.postMeFeedback),
    )
    .handle(
      "putMeSharing",
      fromMachineRoute("machineToken.putMeSharing", machineTokenRoutes.putMeSharing),
    )
    .handle("meJobs", fromMachineRoute("machineToken.meJobs", machineTokenRoutes.meJobs))
    .handle(
      "meJobsByJobId",
      fromMachineRoute("machineToken.meJobsByJobId", machineTokenRoutes.meJobsByJobId),
    )
    .handle(
      "meJobsByJobIdFailure",
      fromMachineRoute(
        "machineToken.meJobsByJobIdFailure",
        machineTokenRoutes.meJobsByJobIdFailure,
      ),
    )
    .handle(
      "meWorkspaces",
      fromMachineRoute("machineToken.meWorkspaces", machineTokenRoutes.meWorkspaces),
    )
    .handle(
      "putMeWorkspacesByWorkspaceId",
      fromMachineRoute(
        "machineToken.putMeWorkspacesByWorkspaceId",
        machineTokenRoutes.putMeWorkspacesByWorkspaceId,
      ),
    )
    .handle(
      "deleteMeWorkspacesByWorkspaceId",
      fromMachineRoute(
        "machineToken.deleteMeWorkspacesByWorkspaceId",
        machineTokenRoutes.putMeWorkspacesByWorkspaceId,
      ),
    )
    .handle(
      "putMeProvidersByProviderConnection",
      fromMachineRoute(
        "machineToken.putMeProvidersByProviderConnection",
        machineTokenRoutes.putMeProvidersByProviderConnection,
      ),
    )
    .handle(
      "postMeByAction",
      fromMachineRoute("machineToken.postMeByAction", machineTokenRoutes.postMeByAction),
    ),
);
