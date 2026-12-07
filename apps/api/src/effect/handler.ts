import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import type { Context as HonoContext } from "hono";
import type { AppEnv } from "../app.ts";
import { RoutactApi } from "./api.ts";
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
import { RequestScope, type RequestVariables } from "./request-scope.ts";
import { WorkerEnv, WorkerExecution } from "./worker-env.ts";

const ApiLayer = Layer.mergeAll(HttpApiBuilder.layer(RoutactApi), AuthRoutesLive).pipe(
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

// Hono matches a path param of any length; signed tokens (unsubscribe links) run past the
// router's default of 100 characters.
const web = HttpRouter.toWebHandler(ApiLayer, {
  disableLogger: true,
  routerConfig: { maxParamLength: 4096 },
});

/**
 * Answers a request on a path the Effect API owns, with this request's Worker bindings and a fresh
 * record for what its middleware resolves.
 */
export function handleEffectRequest(c: HonoContext<AppEnv>): Promise<Response> {
  const execution = {
    get executionCtx() {
      return c.executionCtx;
    },
  };

  const context = Context.make(WorkerEnv, c.env).pipe(
    // The middleware (src/effect/middleware.ts) fills this request's variables in.
    // SAFETY: each field is set by the middleware its endpoint lists before a handler reads it,
    // as Hono's c.var was.
    Context.add(RequestScope, {} as RequestVariables),
    Context.add(WorkerExecution, execution),
  );

  return web.handler(c.req.raw, context);
}
