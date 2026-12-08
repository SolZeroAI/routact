import { HttpApiBuilder } from "effect/http-api";
import { providerRoutes } from "../providers/routes/providers.ts";
import { providerAccountRoutes } from "../providers/routes/provider-account.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// CI providers: the catalog, each provider's connection (tokens and OAuth trips), minutes, spend and trends, and a provider's own account page. The shared handlers are in src/providers/routes.

export const ProvidersLive = HttpApiBuilder.group(KinhinRelayApi, "providers", (handlers) =>
  handlers
    .handle("catalog", fromRoute("providers.catalog", providerRoutes.catalog))
    .handle("connections", fromRoute("providers.connections", providerRoutes.connections))
    .handle(
      "blacksmithMinutes",
      fromRoute("providers.blacksmithMinutes", providerRoutes.blacksmithMinutes),
    )
    .handle(
      "checklaneMinutes",
      fromRoute("providers.checklaneMinutes", providerRoutes.checklaneMinutes),
    )
    .handle(
      "groundboxMinutes",
      fromRoute("providers.groundboxMinutes", providerRoutes.groundboxMinutes),
    )
    .handle("spend", fromRoute("providers.spend", providerRoutes.spend))
    .handle("boatReadiness", fromRoute("providers.boatReadiness", providerRoutes.boatReadiness))
    .handle("boatConnect", fromRoute("providers.boatConnect", providerRoutes.boatConnect))
    .handle("boatCallback", fromRoute("providers.boatCallback", providerRoutes.boatCallback))
    .handle(
      "groundboxConnect",
      fromRoute("providers.groundboxConnect", providerRoutes.groundboxConnect),
    )
    .handle(
      "groundboxCallback",
      fromRoute("providers.groundboxCallback", providerRoutes.groundboxCallback),
    )
    .handle(
      "putByProviderConnection",
      fromRoute("providers.putByProviderConnection", providerRoutes.putByProviderConnection),
    )
    .handle(
      "postByProviderConnectionTest",
      fromRoute(
        "providers.postByProviderConnectionTest",
        providerRoutes.postByProviderConnectionTest,
      ),
    )
    .handle(
      "deleteByProviderConnection",
      fromRoute("providers.deleteByProviderConnection", providerRoutes.deleteByProviderConnection),
    )
    .handle("list", fromRoute("providers.list", providerRoutes.list))
    .handle(
      "byProviderTrends",
      fromRoute("providers.byProviderTrends", providerRoutes.byProviderTrends),
    )
    .handle("byProvider", fromRoute("providers.byProvider", providerRoutes.byProvider)),
);

export const ProviderAccountLive = HttpApiBuilder.group(
  KinhinRelayApi,
  "providerAccount",
  (handlers) =>
    handlers
      .handle("list", fromRoute("providerAccount.list", providerAccountRoutes.list))
      .handle("putList", fromRoute("providerAccount.putList", providerAccountRoutes.putList))
      .handle("postHide", fromRoute("providerAccount.postHide", providerAccountRoutes.postHide))
      .handle("postCheck", fromRoute("providerAccount.postCheck", providerAccountRoutes.postCheck)),
);
