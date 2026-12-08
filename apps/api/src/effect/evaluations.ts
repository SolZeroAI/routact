import { HttpApiBuilder } from "effect/http-api";
import { evaluationHandlers } from "../routes/evaluations.ts";
import { KinhinRelayApi } from "./api.ts";
import { fromRoute } from "./request.ts";

// Evaluations: trial runs of a workflow on other runners, from the dashboard (the session's user in its active workspace) or from a machine as its owner (`kinhin-relay evaluate`). Both serve the shared handlers in src/routes/evaluations.ts.

export const EvaluationsLive = HttpApiBuilder.group(KinhinRelayApi, "evaluations", (handlers) =>
  handlers
    .handle("workflows", fromRoute("evaluations.workflows", evaluationHandlers.workflows))
    .handle("history", fromRoute("evaluations.history", evaluationHandlers.history))
    .handle("providers", fromRoute("evaluations.providers", evaluationHandlers.providers))
    .handle("providerApp", fromRoute("evaluations.providerApp", evaluationHandlers.providerApp))
    .handle("recent", fromRoute("evaluations.recent", evaluationHandlers.recent))
    .handle("list", fromRoute("evaluations.list", evaluationHandlers.list))
    .handle("postList", fromRoute("evaluations.postList", evaluationHandlers.postList))
    .handle("byId", fromRoute("evaluations.byId", evaluationHandlers.byId))
    .handle(
      "byIdJobsByJobIdFailure",
      fromRoute("evaluations.byIdJobsByJobIdFailure", evaluationHandlers.byIdJobsByJobIdFailure),
    )
    .handle(
      "postByIdRetry",
      fromRoute("evaluations.postByIdRetry", evaluationHandlers.postByIdRetry),
    )
    .handle(
      "postByIdCancel",
      fromRoute("evaluations.postByIdCancel", evaluationHandlers.postByIdCancel),
    ),
);

export const MachineEvaluationsLive = HttpApiBuilder.group(
  KinhinRelayApi,
  "machineEvaluations",
  (handlers) =>
    handlers
      .handle("workflows", fromRoute("machineEvaluations.workflows", evaluationHandlers.workflows))
      .handle("history", fromRoute("machineEvaluations.history", evaluationHandlers.history))
      .handle("providers", fromRoute("machineEvaluations.providers", evaluationHandlers.providers))
      .handle(
        "providerApp",
        fromRoute("machineEvaluations.providerApp", evaluationHandlers.providerApp),
      )
      .handle("recent", fromRoute("machineEvaluations.recent", evaluationHandlers.recent))
      .handle("list", fromRoute("machineEvaluations.list", evaluationHandlers.list))
      .handle("postList", fromRoute("machineEvaluations.postList", evaluationHandlers.postList))
      .handle("byId", fromRoute("machineEvaluations.byId", evaluationHandlers.byId))
      .handle(
        "byIdJobsByJobIdFailure",
        fromRoute(
          "machineEvaluations.byIdJobsByJobIdFailure",
          evaluationHandlers.byIdJobsByJobIdFailure,
        ),
      )
      .handle(
        "postByIdRetry",
        fromRoute("machineEvaluations.postByIdRetry", evaluationHandlers.postByIdRetry),
      )
      .handle(
        "postByIdCancel",
        fromRoute("machineEvaluations.postByIdCancel", evaluationHandlers.postByIdCancel),
      ),
);
