import { FLAG_KEYS, type FlagKey, type Flags } from "@kinhin-relay/api-types";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import { evaluateFlag, flagTargeting } from "../flags.ts";
import { KinhinRelayApi } from "./api.ts";
import { requestContext } from "./request.ts";

// The dashboard's feature flags (src/flags.ts): each flag's value for the signed-in user in their
// active workspace. The dashboard can't read Flagship itself, since that needs an API token in the
// browser, so it reads them here.
const evaluateFlags = Effect.fn("flags.evaluate")(function* () {
  const c = yield* requestContext;

  const targeting = flagTargeting(c.var);

  const evaluateOne = (key: FlagKey) =>
    Effect.promise(() => evaluateFlag(c.env.FLAGS, key, targeting)).pipe(
      Effect.map((value) => [key, value] as const),
    );

  const values = yield* Effect.forEach(FLAG_KEYS, evaluateOne, { concurrency: "unbounded" });

  const flags: Flags = Object.fromEntries(values);

  return flags;
});

export const FlagsLive = HttpApiBuilder.group(KinhinRelayApi, "flags", (handlers) =>
  handlers.handle("get", () => evaluateFlags()),
);
