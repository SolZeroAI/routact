import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import { KinhinRelayApi } from "./api.ts";

const HEALTHY = { ok: true } as const;

export const HealthLive = HttpApiBuilder.group(KinhinRelayApi, "health", (handlers) =>
  handlers.handle("get", () => Effect.succeed(HEALTHY)),
);
