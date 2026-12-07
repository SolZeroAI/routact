import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import type { Env } from "../env.ts";
import { RoutactApi } from "./api.ts";
import { HealthLive } from "./health.ts";
import { WorkerEnv } from "./worker-env.ts";

const ApiLayer = HttpApiBuilder.layer(RoutactApi).pipe(
  Layer.provide(HealthLive),
  Layer.provide(HttpServer.layerServices),
  Layer.provide(Logger.layer([Logger.consoleJson])),
);

const web = HttpRouter.toWebHandler(ApiLayer, { disableLogger: true });

/** Answers a request on a path the Effect API owns, with this request's Worker bindings. */
export function handleEffectRequest(request: Request, env: Env): Promise<Response> {
  return web.handler(request, Context.make(WorkerEnv, env));
}
