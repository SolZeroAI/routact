import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import { RoutactApi } from "./api.ts";

const HEALTHY = { ok: true } as const;

export const HealthLive = HttpApiBuilder.group(RoutactApi, "health", (handlers) =>
  handlers.handle("get", () => Effect.succeed(HEALTHY)),
);
