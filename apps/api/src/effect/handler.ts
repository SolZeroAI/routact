import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import type { Context as HonoContext } from "hono";
import type { AppEnv } from "../app.ts";
import { RoutactApi } from "./api.ts";
import { FlagsLive } from "./flags.ts";
import { HealthLive } from "./health.ts";
import { StatusLive } from "./status.ts";
import { TelemetryLive } from "./telemetry.ts";
import { RequestScope } from "./request-scope.ts";
import { WorkerEnv } from "./worker-env.ts";

const ApiLayer = HttpApiBuilder.layer(RoutactApi).pipe(
  Layer.provide([HealthLive, StatusLive, FlagsLive, TelemetryLive]),
  Layer.provide(HttpServer.layerServices),
  Layer.provide(Logger.layer([Logger.consoleJson])),
);

const web = HttpRouter.toWebHandler(ApiLayer, { disableLogger: true });

/**
 * Answers a request on a path the Effect API owns, with this request's Worker bindings and what
 * Hono's middleware resolved for it.
 */
export function handleEffectRequest(c: HonoContext<AppEnv>): Promise<Response> {
  const context = Context.make(WorkerEnv, c.env).pipe(Context.add(RequestScope, { ...c.var }));

  return web.handler(c.req.raw, context);
}
