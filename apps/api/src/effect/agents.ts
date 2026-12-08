import { HttpApiBuilder } from "effect/http-api";
import { agentRoutes } from "../routes/agents.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// Agents (OAuth clients through the MCP server): granting and approving them, and the workspace's list of them. The shared handlers in src/routes/agents.ts.

export const AgentsLive = HttpApiBuilder.group(KinhinRelayApi, "agents", (handlers) =>
  handlers
    .handle("postGrants", fromRoute("agents.postGrants", agentRoutes.postGrants))
    .handle(
      "postDeviceApprove",
      fromRoute("agents.postDeviceApprove", agentRoutes.postDeviceApprove),
    )
    .handle("grantsPending", fromRoute("agents.grantsPending", agentRoutes.grantsPending))
    .handle("list", fromRoute("agents.list", agentRoutes.list))
    .handle("putByIdChanges", fromRoute("agents.putByIdChanges", agentRoutes.putByIdChanges))
    .handle("deleteById", fromRoute("agents.deleteById", agentRoutes.deleteById)),
);
