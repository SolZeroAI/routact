import { HttpApiBuilder } from "effect/http-api";
import { stripeRoutes } from "../routes/stripe.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";
import { unsubscribeRoutes } from "../unsubscribe.ts";

// Stripe's webhook (docs/stripe.md): public, authenticated by its signature over the raw body.

export const StripeLive = HttpApiBuilder.group(KinhinRelayApi, "stripe", (handlers) =>
  handlers.handle("postWebhook", fromRoute("stripe.postWebhook", stripeRoutes.postWebhook)),
);

// Signed unsubscribe links from emails: a confirm page and the one-click POST. No session.

export const UnsubscribeLive = HttpApiBuilder.group(KinhinRelayApi, "unsubscribe", (handlers) =>
  handlers
    .handle("byToken", fromRoute("unsubscribe.byToken", unsubscribeRoutes.byToken))
    .handle("postByToken", fromRoute("unsubscribe.postByToken", unsubscribeRoutes.postByToken)),
);
