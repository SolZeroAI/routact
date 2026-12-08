import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { AGENT_WORKSPACE_HEADER } from "../auth/agent-auth.ts";
import { sendFeedback } from "../feedback/store.ts";
import { KinhinRelayApi } from "./api.ts";
import { answerAppErrors, jsonBody, requestContext } from "./request.ts";

// Feedback from the dashboard or an agent (src/feedback/store.ts has the rules): stored, rate
// limited per sender, and emailed to the team after the response.
const send = Effect.fn("feedback.send")(function* () {
  const c = yield* requestContext;
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* jsonBody;
  const requested = request.headers[AGENT_WORKSPACE_HEADER.toLowerCase()];
  const stored = yield* Effect.promise(() => sendFeedback(c, requested, body));

  return HttpServerResponse.jsonUnsafe(stored, { status: 201 });
});

export const FeedbackLive = HttpApiBuilder.group(KinhinRelayApi, "feedback", (handlers) =>
  handlers.handle("send", () => answerAppErrors(send())),
);
