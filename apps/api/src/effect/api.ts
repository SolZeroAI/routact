/**
 * The API's Effect HttpApi. Route modules move here from Hono one group at a time
 * (docs/routact-migration.md); app.ts hands each moved path to this API's web handler.
 */
import * as Schema from "effect/Schema";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

const Health = Schema.Struct({ ok: Schema.Literal(true) });

/** GET /api/health: public, with no auth or D1, so it answers while either is down. */
export class HealthGroup extends HttpApiGroup.make("health").add(
  HttpApiEndpoint.get("get", "/api/health", { success: Health }),
) {}

export class RoutactApi extends HttpApi.make("routact").add(HealthGroup) {}
