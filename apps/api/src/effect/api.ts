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

const UpstreamStatusSchema = Schema.Struct({
  name: Schema.String,
  state: Schema.Literals(["degraded", "downtime"]),
});

export type UpstreamStatus = typeof UpstreamStatusSchema.Type;

/**
 * What GET /api/status answers. `state` is null when the status page couldn't be read. Better
 * Stack leaves third-party rows out of the page's overall state, so `state` is the service's own
 * and `upstream` lists the vendors with trouble, worst first.
 */
export const ServiceStatus = Schema.Struct({
  state: Schema.NullOr(Schema.Literals(["operational", "degraded", "downtime", "maintenance"])),
  incident: Schema.NullOr(Schema.String),
  upstream: Schema.Array(UpstreamStatusSchema),
});

export type ServiceStatus = typeof ServiceStatus.Type;

/** GET /api/status: public, cached for a minute, readable from any origin. */
export class StatusGroup extends HttpApiGroup.make("status").add(
  HttpApiEndpoint.get("get", "/api/status", { success: ServiceStatus }),
) {}

/**
 * GET /api/flags: every flag's value for the signed-in user in their active workspace. Hono's
 * requireUser and requireWorkspace still run first (app.ts).
 */
export class FlagsGroup extends HttpApiGroup.make("flags").add(
  HttpApiEndpoint.get("get", "/api/flags", {
    success: Schema.Record(Schema.String, Schema.Boolean),
  }),
) {}

export class RoutactApi extends HttpApi.make("routact")
  .add(HealthGroup)
  .add(StatusGroup)
  .add(FlagsGroup) {}
