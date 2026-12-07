/**
 * GitHub webhook ingress. Verifies each delivery, turns it into a compact WebhookMessage and puts it
 * on the `kinhin-relay-github-webhooks` queue. The API Worker consumes that queue and does the work.
 *
 * This Worker is kept apart from the API so that API deploys, and bugs in processing, never change
 * what GitHub sees: a bad API deploy only makes messages retry (and, past the retry budget, land in
 * the dead letter queue), it never fails a delivery. Keep this file small and boring.
 *
 * Responses, as GitHub's Recent Deliveries shows them (failures carry a @kinhin-relay/errors code):
 * - 200 ping
 * - 202 accepted (queued, or an event this Worker doesn't act on)
 * - 401 bad or missing signature
 * - 404 a path that isn't a webhook endpoint; 405 a method other than POST on one
 * - 500 the path's webhook secret can't be read from the Secrets Store
 * - 503 the queue rejected the message; GitHub doesn't retry, so redeliver from the App settings
 */
import { tracing } from "cloudflare:workers";
import type { ErrorCode } from "@kinhin-relay/errors";
import {
  toWebhookMessage,
  verifyGitHubSignature,
  type WebhookApp,
  type WebhookMessage,
} from "@kinhin-relay/github-webhooks";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import {
  WebhookEnqueueFailed,
  WebhookSecretNotConfigured,
  WebhookSignatureInvalid,
  WebhooksApi,
  errorBody,
} from "./api.ts";

export interface Env {
  WEBHOOK_QUEUE: Queue<WebhookMessage>;
  // Secrets Store bindings; read with get(). One per GitHub App.
  GITHUB_WEBHOOK_SECRET: SecretsStoreSecret;
  GITHUB_CHECK_WEBHOOK_SECRET: SecretsStoreSecret;
  GITHUB_SPEND_WEBHOOK_SECRET: SecretsStoreSecret;
}

/** The Worker's bindings for the request being handled. */
class WorkerEnv extends Context.Service<WorkerEnv, Env>()("webhooks/WorkerEnv") {}

// The paths GitHub posts to, one per App, each signed with that App's own secret and taking only
// the events that App acts on (others get a 202 and are dropped). GitHub sends check_suite to any
// App that can write checks, so the main App would get them too without its list. Messages from
// the Checks App are tagged so the consumer never mistakes them for the main App's. The dashboard
// Worker forwards /api/webhooks/* here over a service binding; this Worker's own workers.dev URL
// and custom domain answer the same paths.
interface Route {
  secret: "GITHUB_WEBHOOK_SECRET" | "GITHUB_CHECK_WEBHOOK_SECRET" | "GITHUB_SPEND_WEBHOOK_SECRET";
  events: ReadonlySet<WebhookMessage["event"]>;
  app: WebhookApp | undefined;
}

const MAIN_APP: Route = {
  secret: "GITHUB_WEBHOOK_SECRET",
  events: new Set([
    "workflow_job",
    "workflow_run",
    "installation",
    "installation_repositories",
    "repository",
    "pull_request",
    // Someone revoked the App's sign-in authorization: the API forgets their GitHub tokens.
    "github_app_authorization",
  ]),
  app: undefined,
};

const CHECKS_APP: Route = {
  secret: "GITHUB_CHECK_WEBHOOK_SECRET",
  events: new Set(["installation", "installation_repositories", "pull_request", "check_suite"]),
  app: "checks",
};

// The Spend App subscribes to no events; GitHub still sends it installation events, which say
// which orgs installed it.
const SPEND_APP: Route = {
  secret: "GITHUB_SPEND_WEBHOOK_SECRET",
  events: new Set(["installation"]),
  app: "spend",
};

const WEBHOOK_PATHS = [
  "/api/webhooks/github",
  "/api/webhooks/github-checks",
  "/api/webhooks/github-spend",
] as const;

/** The fields every log line about a delivery carries. */
type DeliverySummary = {
  app: WebhookApp | undefined;
  event: string;
  deliveryId: string;
  action?: unknown;
  installationId?: unknown;
  repository?: unknown;
};

const PayloadFields = Schema.Struct({
  action: Schema.optional(Schema.Unknown),
  installation: Schema.optional(Schema.Struct({ id: Schema.optional(Schema.Unknown) })),
  repository: Schema.optional(Schema.Struct({ full_name: Schema.optional(Schema.Unknown) })),
});

const PONG = { ok: true } as const;

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const payloadFields = Schema.decodeUnknownOption(PayloadFields);

// The binding is missing when the deploy doesn't declare it, get() throws when the store has no
// secret by that name, and an empty value is no secret. All three mean "not configured".
const readSecret = (binding: SecretsStoreSecret | undefined) =>
  Effect.tryPromise(async () => (await binding?.get()) ?? "").pipe(
    Effect.filterOrFail((value) => value.length > 0),
  );

const withSecret = Effect.fn(function* (route: Route, delivery: Delivery) {
  const env = yield* WorkerEnv;

  return yield* readSecret(env[route.secret]).pipe(
    Effect.tapError(() =>
      Effect.logError("github webhook secret not configured", delivery.summary),
    ),
    Effect.mapError(
      () => new WebhookSecretNotConfigured(errorBody("WEBHOOK_SECRET_NOT_CONFIGURED")),
    ),
  );
});

const verify = (secret: string, delivery: Delivery) =>
  Effect.promise(() => verifyGitHubSignature(secret, delivery.body, delivery.signature)).pipe(
    Effect.filterOrFail(
      (signed) => signed,
      () => new WebhookSignatureInvalid(errorBody("WEBHOOK_SIGNATURE_INVALID")),
    ),
    Effect.tapError(() => Effect.logWarning("github webhook signature rejected", delivery.summary)),
  );

const pong = (delivery: Delivery) =>
  Effect.logInfo("github webhook received", delivery.summary).pipe(Effect.map(() => PONG));

const ignore = (summary: DeliverySummary) => Effect.logInfo("github webhook ignored", summary);

const enqueue = Effect.fn(function* (message: WebhookMessage, summary: DeliverySummary) {
  const env = yield* WorkerEnv;

  return yield* Effect.tryPromise(() => env.WEBHOOK_QUEUE.send(message)).pipe(
    Effect.tapError((error) =>
      Effect.logError("github webhook enqueue failed", { ...summary, error: String(error.cause) }),
    ),
    Effect.mapError(() => new WebhookEnqueueFailed(errorBody("WEBHOOK_ENQUEUE_FAILED"))),
    Effect.flatMap(() => Effect.logInfo("github webhook queued", summary)),
  );
});

/** A signed delivery that isn't a ping: queue it when its App acts on the event. */
const accept = Effect.fn(function* (route: Route, delivery: Delivery) {
  // A signed body that isn't JSON leaves nothing to act on.
  const payload = Option.getOrNull(parseJson(delivery.body));
  const fields = Option.getOrUndefined(payloadFields(payload));

  const summary: DeliverySummary = {
    ...delivery.summary,
    action: fields?.action,
    installationId: fields?.installation?.id,
    repository: fields?.repository?.full_name,
  };

  const message = Option.fromNullishOr(
    toWebhookMessage(delivery.summary.event, delivery.summary.deliveryId, payload),
  ).pipe(
    Option.filter((parsed) => route.events.has(parsed.event)),
    Option.map((parsed): WebhookMessage => ({ ...parsed, app: route.app })),
  );

  return yield* Option.match(message, {
    onNone: () => ignore(summary),
    onSome: (queued) => enqueue(queued, summary),
  });
});

/** What one delivery carries, read once from the request. */
type Delivery = { summary: DeliverySummary; body: string; signature: string | null };

const readDelivery = Effect.fn(function* (route: Route) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const body = yield* Effect.orDie(request.text);

  const delivery: Delivery = {
    body,
    signature: request.headers["x-hub-signature-256"] ?? null,
    summary: {
      app: route.app,
      event: request.headers["x-github-event"] ?? "",
      deliveryId: request.headers["x-github-delivery"] ?? "",
    },
  };

  return delivery;
});

const deliver = Effect.fn("webhook.deliver")(function* (route: Route) {
  const delivery = yield* readDelivery(route);
  const secret = yield* withSecret(route, delivery);

  yield* verify(secret, delivery);

  return yield* Match.value(delivery.summary.event).pipe(
    Match.when("ping", () => pong(delivery)),
    Match.orElse(() => accept(route, delivery)),
  );
});

const WebhooksLive = HttpApiBuilder.group(WebhooksApi, "webhooks", (handlers) =>
  handlers
    .handle("github", () => deliver(MAIN_APP))
    .handle("githubChecks", () => deliver(CHECKS_APP))
    .handle("githubSpend", () => deliver(SPEND_APP)),
);

const jsonError = (code: ErrorCode, status: number, headers?: Record<string, string>) =>
  HttpServerResponse.jsonUnsafe(errorBody(code), { status, headers });

/** 405 for other methods on a webhook path, and 404 for every other path. */
const FallbackRoutes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    yield* Effect.forEach(
      WEBHOOK_PATHS.flatMap((path) =>
        (["GET", "PUT", "PATCH", "DELETE"] as const).map((method) => ({ method, path })),
      ),
      ({ method, path }) =>
        router.add(
          method,
          path,
          Effect.succeed(jsonError("METHOD_NOT_ALLOWED", 405, { allow: "POST" })),
        ),
      { concurrency: 1, discard: true },
    );

    yield* router.add("*", "/*", Effect.succeed(jsonError("NOT_FOUND", 404)));
  }),
);

const AppLayer = Layer.mergeAll(
  HttpApiBuilder.layer(WebhooksApi).pipe(Layer.provide(WebhooksLive)),
  FallbackRoutes,
).pipe(Layer.provide(HttpServer.layerServices), Layer.provide(Logger.layer([Logger.consoleJson])));

const web = HttpRouter.toWebHandler(AppLayer, { disableLogger: true });

const ROUTES = new Map<string, Route>([
  ["/api/webhooks/github", MAIN_APP],
  ["/api/webhooks/github-checks", CHECKS_APP],
  ["/api/webhooks/github-spend", SPEND_APP],
]);

/**
 * The Worker's fetch handler. It tags the Workers trace with the delivery first; the delivery id
 * also tags the API's `webhook.process` span, which runs in another trace.
 */
export function handleRequest(request: Request, env: Env): Promise<Response> {
  tracing.getActiveSpan()?.setAttributes({
    "github.app": ROUTES.get(new URL(request.url).pathname)?.app,
    "github.event": request.headers.get("x-github-event") ?? "",
    "github.delivery_id": request.headers.get("x-github-delivery") ?? "",
  });

  return web.handler(request, Context.make(WorkerEnv, env));
}
