/**
 * The webhook ingress as an Effect HttpApi: one endpoint per GitHub App, each taking the raw signed
 * body. Failures answer with the same `{ error: { code, message } }` body as every other API
 * failure, from `@kinhin-relay/errors`, plus the error's tag.
 */
import { ERRORS, type ErrorCode } from "@kinhin-relay/errors";
import * as Schema from "effect/Schema";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";

const ErrorDetail = Schema.Struct({ code: Schema.String, message: Schema.String });

/** The body `@kinhin-relay/errors` gives a code. */
export const errorBody = (code: ErrorCode) => ({ error: { code, message: ERRORS[code].message } });

export class WebhookSignatureInvalid extends Schema.TaggedError<WebhookSignatureInvalid>()(
  "WebhookSignatureInvalid",
  { error: ErrorDetail },
  { httpApiStatus: ERRORS.WEBHOOK_SIGNATURE_INVALID.status },
) {}

export class WebhookSecretNotConfigured extends Schema.TaggedError<WebhookSecretNotConfigured>()(
  "WebhookSecretNotConfigured",
  { error: ErrorDetail },
  { httpApiStatus: ERRORS.WEBHOOK_SECRET_NOT_CONFIGURED.status },
) {}

export class WebhookEnqueueFailed extends Schema.TaggedError<WebhookEnqueueFailed>()(
  "WebhookEnqueueFailed",
  { error: ErrorDetail },
  { httpApiStatus: ERRORS.WEBHOOK_ENQUEUE_FAILED.status },
) {}

/** GitHub's ping, answered with 200. Every other delivery gets an empty 202. */
const Pong = Schema.Struct({ ok: Schema.Literal(true) });

const delivery = <const Name extends string, const Path extends `/${string}`>(
  name: Name,
  path: Path,
) =>
  HttpApiEndpoint.post(name, path, {
    success: [Pong, HttpApiSchema.Accepted],
    error: [WebhookSignatureInvalid, WebhookSecretNotConfigured, WebhookEnqueueFailed],
  });

export class WebhooksGroup extends HttpApiGroup.make("webhooks")
  .add(delivery("github", "/api/webhooks/github"))
  .add(delivery("githubChecks", "/api/webhooks/github-checks"))
  .add(delivery("githubSpend", "/api/webhooks/github-spend")) {}

export class WebhooksApi extends HttpApi.make("webhooks").add(WebhooksGroup) {}
