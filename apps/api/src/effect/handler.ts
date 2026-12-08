import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { HttpRouter, HttpServer, HttpServerRequest } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Env } from "../env.ts";
import { renameSpan } from "../tracing.ts";
import { answerAppErrors } from "./request.ts";
import { KinhinRelayApi } from "./api.ts";
import { AdminProvidersLive } from "./admin-providers.ts";
import { AdminAiLive, AdminLive, AdminPricesLive, AdminStripeLive } from "./admin.ts";
import { StripeLive, UnsubscribeLive } from "./public.ts";
import { ProviderAccountLive, ProvidersLive } from "./providers.ts";

import { EnrollLive, MachineTokenLive, MachinesLive } from "./machines.ts";
import { EvaluationsLive, MachineEvaluationsLive } from "./evaluations.ts";
import { WorkspacesLive } from "./workspaces.ts";
import { AdminWebhooksLive } from "./admin-webhooks.ts";
import { AgentsLive } from "./agents.ts";
import { GitHubLive } from "./github.ts";
import { MeLive } from "./account.ts";
import { ActivityLive, JobTimesLive, RunsLive, SignalsLive, UsageLive } from "./reports.ts";
import { FeedbackLive } from "./feedback.ts";
import { FlagsLive } from "./flags.ts";
import { HealthLive } from "./health.ts";
import { StatusLive } from "./status.ts";
import { TelemetryLive } from "./telemetry.ts";
import { AuthRoutesLive } from "./auth.ts";
import { MiddlewareLive } from "./middleware.ts";
import { WorkerEnv, WorkerExecution } from "./worker-env.ts";

const ApiLayer = Layer.mergeAll(HttpApiBuilder.layer(KinhinRelayApi), AuthRoutesLive).pipe(
  Layer.provide([
    HealthLive,
    StatusLive,
    FlagsLive,
    TelemetryLive,
    FeedbackLive,
    ActivityLive,
    UsageLive,
    JobTimesLive,
    SignalsLive,
    RunsLive,
    MeLive,
    GitHubLive,
    AgentsLive,
    AdminWebhooksLive,
    WorkspacesLive,
    EvaluationsLive,
    MachineEvaluationsLive,
    EnrollLive,
    MachinesLive,
    MachineTokenLive,
    ProvidersLive,
    ProviderAccountLive,
    StripeLive,
    UnsubscribeLive,
    AdminAiLive,
    AdminPricesLive,
    AdminStripeLive,
    AdminLive,
    AdminProvidersLive,
  ]),
  Layer.provide(MiddlewareLive),
  Layer.provide(HttpServer.layerServices),
  Layer.provide(Logger.layer([Logger.consoleJson])),
);

// Each request's trace is named after the endpoint it matched (`GET /api/machines/:id`), so traces
// group by endpoint rather than by URL.
const NameSpan = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const response = yield* httpEffect;
      const request = yield* HttpServerRequest.HttpServerRequest;
      const route = yield* Effect.serviceOption(HttpRouter.RouteContext);

      const path = Option.match(route, {
        onNone: () => new URL(request.originalUrl).pathname,
        onSome: ({ route: matched }) => matched.path,
      });

      renameSpan(`${request.method} ${path}`);

      return response;
    }),
  { global: true },
);

// Signed tokens (unsubscribe links) run past the router's default path param length of 100
// characters. A request no endpoint matches, and any failure an endpoint leaves unanswered, gets
// the API's error answer.
const web = HttpRouter.toWebHandler(Layer.mergeAll(ApiLayer, NameSpan), {
  disableLogger: true,
  routerConfig: { maxParamLength: 4096 },
  middleware: (httpEffect) => answerAppErrors(httpEffect),
});

const noExecutionContext = (): ExecutionContext => {
  throw new Error("This request has no ExecutionContext");
};

/**
 * Answers an API request with this request's Worker bindings and execution context. Without one
 * (tests, scripts), work after the response waits instead (inBackground).
 */
export function handleRequest(request: Request, env: Env, executionCtx?: ExecutionContext) {
  const execution = {
    get executionCtx() {
      return executionCtx ?? noExecutionContext();
    },
  };

  const context = Context.make(WorkerEnv, env).pipe(Context.add(WorkerExecution, execution));

  return web.handler(request, context);
}
