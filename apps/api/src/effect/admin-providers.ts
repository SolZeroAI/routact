import { HttpApiBuilder } from "effect/http-api";
import { adminProviderRoutes } from "../providers/routes/admin-providers.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// Operator admin over provider catalog entries. requireAccess, requireUser and requireOperator run first in app.ts.

export const AdminProvidersLive = HttpApiBuilder.group(
  KinhinRelayApi,
  "adminProviders",
  (handlers) =>
    handlers
      .handle("list", fromRoute("adminProviders.list", adminProviderRoutes.list))
      .handle(
        "putByIdWorkspace",
        fromRoute("adminProviders.putByIdWorkspace", adminProviderRoutes.putByIdWorkspace),
      )
      .handle("postList", fromRoute("adminProviders.postList", adminProviderRoutes.postList))
      .handle("putById", fromRoute("adminProviders.putById", adminProviderRoutes.putById))
      .handle("patchById", fromRoute("adminProviders.patchById", adminProviderRoutes.patchById))
      .handle("deleteById", fromRoute("adminProviders.deleteById", adminProviderRoutes.deleteById)),
);
