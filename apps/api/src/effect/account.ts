import { HttpApiBuilder } from "effect/http-api";
import { meRoutes } from "../routes/me.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// The signed-in person's own account: profile, email choices, legal agreement, time zone, analytics and deletion. requireUser runs first in app.ts.

export const MeLive = HttpApiBuilder.group(KinhinRelayApi, "me", (handlers) =>
  handlers
    .handle("get", fromRoute("me.get", meRoutes.get))
    .handle("notifications", fromRoute("me.notifications", meRoutes.notifications))
    .handle(
      "putNotificationsType",
      fromRoute("me.putNotificationsType", meRoutes.putNotificationsType),
    )
    .handle("postLegal", fromRoute("me.postLegal", meRoutes.postLegal))
    .handle("putTimeZone", fromRoute("me.putTimeZone", meRoutes.putTimeZone))
    .handle("putAnalytics", fromRoute("me.putAnalytics", meRoutes.putAnalytics))
    .handle("deletion", fromRoute("me.deletion", meRoutes.deletion))
    .handle("delete", fromRoute("me.delete", meRoutes.delete)),
);
