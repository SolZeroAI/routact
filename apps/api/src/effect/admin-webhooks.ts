import { HttpApiBuilder } from "effect/http-api";
import { adminWebhookRoutes } from "../routes/admin-webhooks.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// Operator admin over GitHub webhook dead letters: list, replay and drop. requireAccess runs on /api/admin/* in app.ts.

export const AdminWebhooksLive = HttpApiBuilder.group(KinhinRelayApi, "adminWebhooks", (handlers) =>
  handlers
    .handle("deadLetters", fromRoute("adminWebhooks.deadLetters", adminWebhookRoutes.deadLetters))
    .handle(
      "postDeadLettersReplay",
      fromRoute("adminWebhooks.postDeadLettersReplay", adminWebhookRoutes.postDeadLettersReplay),
    )
    .handle(
      "postDeadLettersByIdReplay",
      fromRoute(
        "adminWebhooks.postDeadLettersByIdReplay",
        adminWebhookRoutes.postDeadLettersByIdReplay,
      ),
    )
    .handle(
      "deleteDeadLettersById",
      fromRoute("adminWebhooks.deleteDeadLettersById", adminWebhookRoutes.deleteDeadLettersById),
    ),
);
