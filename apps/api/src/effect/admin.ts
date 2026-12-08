import { HttpApiBuilder } from "effect/http-api";
import { adminAiRoutes } from "../routes/admin-ai.ts";
import { adminPriceRoutes } from "../routes/admin-prices.ts";
import { adminStripeRoutes } from "../routes/admin-stripe.ts";
import { adminRoutes } from "../routes/admin.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// Operator admin over D1: users, workspaces, jobs, routing health, AI settings, runner prices and Stripe status. requireAccess, requireUser and requireOperator run first in app.ts.

export const AdminAiLive = HttpApiBuilder.group(KinhinRelayApi, "adminAi", (handlers) =>
  handlers
    .handle("list", fromRoute("adminAi.list", adminAiRoutes.list))
    .handle("putList", fromRoute("adminAi.putList", adminAiRoutes.putList))
    .handle(
      "putWorkspacesById",
      fromRoute("adminAi.putWorkspacesById", adminAiRoutes.putWorkspacesById),
    )
    .handle("postTest", fromRoute("adminAi.postTest", adminAiRoutes.postTest)),
);

export const AdminPricesLive = HttpApiBuilder.group(KinhinRelayApi, "adminPrices", (handlers) =>
  handlers
    .handle("list", fromRoute("adminPrices.list", adminPriceRoutes.list))
    .handle("postCheck", fromRoute("adminPrices.postCheck", adminPriceRoutes.postCheck))
    .handle(
      "postByIdApprove",
      fromRoute("adminPrices.postByIdApprove", adminPriceRoutes.postByIdApprove),
    )
    .handle(
      "postByIdDismiss",
      fromRoute("adminPrices.postByIdDismiss", adminPriceRoutes.postByIdDismiss),
    )
    .handle("postList", fromRoute("adminPrices.postList", adminPriceRoutes.postList))
    .handle("deleteById", fromRoute("adminPrices.deleteById", adminPriceRoutes.deleteById)),
);

export const AdminStripeLive = HttpApiBuilder.group(KinhinRelayApi, "adminStripe", (handlers) =>
  handlers.handle("list", fromRoute("adminStripe.list", adminStripeRoutes.list)),
);

export const AdminLive = HttpApiBuilder.group(KinhinRelayApi, "admin", (handlers) =>
  handlers
    .handle("routing", fromRoute("admin.routing", adminRoutes.routing))
    .handle("users", fromRoute("admin.users", adminRoutes.users))
    .handle("patchUsersById", fromRoute("admin.patchUsersById", adminRoutes.patchUsersById))
    .handle("deleteUsersById", fromRoute("admin.deleteUsersById", adminRoutes.deleteUsersById))
    .handle(
      "deleteWorkspacesById",
      fromRoute("admin.deleteWorkspacesById", adminRoutes.deleteWorkspacesById),
    )
    .handle("jobs", fromRoute("admin.jobs", adminRoutes.jobs))
    .handle("workspaces", fromRoute("admin.workspaces", adminRoutes.workspaces)),
);
