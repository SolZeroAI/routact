// The service's own status, for the dashboard's sidebar and banner and the site's footer. Better
// Stack publishes the status page as JSON at /index.json; this reads it so browsers never call
// Better Stack, and answers only what they show: the overall state and, while something is wrong,
// the open incident's or maintenance's title, plus any upstream service (a third-party row such as
// GitHub) that is having trouble. Public, like /api/health.
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { KinhinRelayApi, ServiceStatus, type UpstreamStatus } from "./api.ts";

const STATUS_PAGE_URL = "https://status.relay.kinhin.dev";
const CACHE_SECONDS = 60;
const UNKNOWN_CACHE_SECONDS = 15;

const SERVICE_STATES = ["operational", "degraded", "downtime", "maintenance"] as const;
const ServiceState = Schema.Literals(SERVICE_STATES);

const Included = Schema.Struct({
  type: Schema.String,
  attributes: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});

type IncludedItem = typeof Included.Type;

const StatusPage = Schema.Struct({
  data: Schema.Struct({ attributes: Schema.Struct({ aggregate_state: Schema.String }) }),
  included: Schema.optional(Schema.Array(Included)),
});

const Resource = Schema.Struct({
  public_name: Schema.String,
  resource_type: Schema.String,
  status: Schema.String,
  // Set when Better Stack hasn't read the vendor's own page for 15 minutes; the row then reads
  // degraded without anything being known to be wrong.
  status_not_updated_since: Schema.optional(Schema.NullOr(Schema.String)),
});

const Report = Schema.Struct({
  title: Schema.String,
  aggregate_state: Schema.optional(Schema.NullOr(Schema.String)),
  starts_at: Schema.optional(Schema.NullOr(Schema.String)),
  ends_at: Schema.optional(Schema.NullOr(Schema.String)),
});

type ReportRow = typeof Report.Type;

type StatusPageBody = typeof StatusPage.Type;

const decodePage = Schema.decodeUnknownEffect(StatusPage);
const decodeState = Schema.decodeUnknownOption(ServiceState);

const decodeResource = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("status_page_resource"), attributes: Resource }),
);

const decodeReport = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("status_report"), attributes: Report }),
);

const decodeTrouble = Schema.decodeUnknownOption(Schema.Literals(["degraded", "downtime"]));

const outagesFirst = Order.mapInput(
  Order.Boolean,
  (row: UpstreamStatus) => row.state !== "downtime",
);

/** Third-party rows that report trouble, outages first. */
const readUpstream = (included: ReadonlyArray<IncludedItem>): Array<UpstreamStatus> =>
  Arr.sort(
    Arr.getSomes(
      included.map((item) =>
        decodeResource(item).pipe(
          Option.map((resource) => resource.attributes),
          Option.filter(
            (row) => row.resource_type === "ThirdPartyService" && !row.status_not_updated_since,
          ),
          Option.flatMap((row) =>
            Option.map(decodeTrouble(row.status), (state) => ({ name: row.public_name, state })),
          ),
        ),
      ),
    ),
    outagesFirst,
  );

const time = (value: string | null | undefined) => Date.parse(value ?? "");

const isOpen = (now: number) => (report: ReportRow) =>
  report.aggregate_state !== "resolved" &&
  (!report.starts_at || time(report.starts_at) <= now) &&
  (!report.ends_at || time(report.ends_at) > now);

const newestFirst = Order.mapInput(Order.flip(Order.Number), (report: ReportRow) =>
  time(report.starts_at),
);

/** The newest report that has started, hasn't ended and isn't resolved. */
const openIncident = (included: ReadonlyArray<IncludedItem>, now: number) =>
  Arr.head(
    Arr.sort(
      Arr.getSomes(
        included.map((item) => Option.map(decodeReport(item), (report) => report.attributes)),
      ).filter(isOpen(now)),
      newestFirst,
    ),
  ).pipe(
    Option.map((report) => report.title),
    Option.getOrNull,
  );

/** The state, open report title and troubled upstream services out of Better Stack's index.json. */
export function readStatusPage(page: StatusPageBody, now = Date.now()): ServiceStatus {
  const included = page.included ?? [];
  const state = Option.getOrNull(decodeState(page.data.attributes.aggregate_state));
  const upstream = readUpstream(included);

  return Match.value(state).pipe(
    Match.when(Match.null, () => ({ state, incident: null, upstream })),
    Match.when("operational", () => ({ state, incident: null, upstream })),
    Match.orElse(() => ({ state, incident: openIncident(included, now), upstream })),
  );
}

const UNKNOWN: ServiceStatus = { state: null, incident: null, upstream: [] };

const fetchStatusPage = Effect.tryPromise(() =>
  fetch(`${STATUS_PAGE_URL}/index.json`, {
    cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
  }),
).pipe(
  Effect.filterOrFail((response) => response.ok),
  Effect.flatMap((response) => Effect.tryPromise(() => response.json())),
  Effect.flatMap((body) => decodePage(body)),
  Effect.map((page) => readStatusPage(page)),
  Effect.tapError((error) =>
    Effect.logWarning("couldn't read the status page", { event: "status.read_failed", error }),
  ),
  Effect.orElseSucceed(() => UNKNOWN),
);

/** A minute while the page answers; a quarter of that while it doesn't, so the dot recovers soon. */
const maxAge = (status: ServiceStatus) =>
  Match.value(status.state).pipe(
    Match.when(Match.null, () => UNKNOWN_CACHE_SECONDS),
    Match.orElse(() => CACHE_SECONDS),
  );

const respond = (status: ServiceStatus) =>
  HttpServerResponse.jsonUnsafe(status, {
    headers: {
      // The site reads this from its own domain, and the answer is the same page for everyone.
      "access-control-allow-origin": "*",
      "cache-control": `public, max-age=${maxAge(status)}`,
    },
  });

export const StatusLive = HttpApiBuilder.group(KinhinRelayApi, "status", (handlers) =>
  handlers.handle("get", () => Effect.map(fetchStatusPage, respond)),
);
