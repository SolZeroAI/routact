import { JOB_LOG_CHOICES } from "@kinhin-relay/activity";
import { AppError } from "@kinhin-relay/errors";
import * as Effect from "effect/Effect";
import { HttpApiBuilder } from "effect/http-api";
import { z } from "zod";
import {
  deleteBucket,
  saveBucket,
  bucketView,
  testBucketSettings,
} from "../telemetry/bucket-settings.ts";
import {
  deleteTelemetry,
  saveTelemetry,
  telemetryView,
  testTelemetry,
} from "../telemetry/settings.ts";
import { destinationChanged, logsChanged } from "../telemetry/setting-changes.ts";
import { KinhinRelayApi } from "./api.ts";
import { answerAppErrors, jsonBody, requestContext, requirePresent } from "./request.ts";

// Settings → Telemetry: where the workspace sends its CI traces and job logs, and the bucket that
// archives job logs. Any member can look; owners and admins change them (requireManager runs in
// app.ts), and a change to which logs go out, or where, shows in Activity. Header values and the
// secret access key never come back.

// An HTTP header name (RFC 9110 token).
const HeaderName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/);

/** Header names must be unique, and content-type is ours to set. */
const namesAllowed = (names: string[]) =>
  new Set(names).size === names.length && !names.includes("content-type");

const TelemetryBody = z.object({
  endpoint: z.string().trim().min(1).max(2048),
  headers: z
    .array(z.object({ name: HeaderName, value: z.string().trim().max(4096).optional() }))
    .max(20)
    .refine((headers) => namesAllowed(headers.map((h) => h.name.toLowerCase()))),
  serviceName: z.string().trim().max(200),
  enabled: z.boolean(),
  logs: z.enum(JOB_LOG_CHOICES).optional(),
});

const BucketBody = z.object({
  endpoint: z.string().trim().min(1).max(2048),
  bucket: z.string().trim().min(1).max(63),
  region: z.string().trim().max(50),
  prefix: z.string().trim().max(512),
  accessKeyId: z.string().trim().max(256).optional(),
  secretAccessKey: z.string().trim().max(1024).optional(),
  logs: z.enum(JOB_LOG_CHOICES),
});

/** The body parsed with `schema`, or `invalid` when it doesn't fit. */
const parseBody = <T>(schema: z.ZodType<T>, invalid: () => AppError) =>
  Effect.flatMap(jsonBody, (body) => Effect.try({ try: () => schema.parse(body), catch: invalid }));

const invalidHeaders = () =>
  new AppError("INVALID_REQUEST", {
    message: "Check the header names: letters, numbers and dashes, each used once.",
  });

/** A save's result, or its AppError when the settings didn't check out. */
type SaveFailure = {
  ok: false;
  error: ConstructorParameters<typeof AppError>[0];
  message?: string;
};

const saveFailed = ({ error, message }: SaveFailure) => new AppError(error, { message });

function saved<R extends { ok: true } | SaveFailure>(result: R) {
  const outcome = Effect.succeed(result);

  return Effect.filterOrFail(
    outcome,
    (value): value is Extract<R, { ok: true }> => value.ok,
    // SAFETY: the refinement above keeps every `ok: true` result, so what's left is a SaveFailure.
    (failure) => saveFailed(failure as SaveFailure),
  );
}

const getTelemetry = Effect.fn("telemetry.get")(function* () {
  const c = yield* requestContext;

  return yield* Effect.promise(() => telemetryView(c.var.db, c.var.workspace.id));
});

const putTelemetry = Effect.fn("telemetry.save")(function* () {
  const c = yield* requestContext;
  const body = yield* parseBody(TelemetryBody, invalidHeaders);
  const workspaceId = c.var.workspace.id;

  const result = yield* Effect.promise(() =>
    saveTelemetry(c.env, c.var.db, workspaceId, c.var.user!.id, body),
  ).pipe(Effect.flatMap(saved));

  yield* Effect.promise(() =>
    Promise.all([
      logsChanged(c, "settings.job_logs", result.previousLogs, result.telemetry.logs),
      destinationChanged(c, "endpoint", new URL(result.telemetry.endpoint).host, result.changes),
    ]),
  );

  return result.telemetry;
});

const deleteTelemetrySettings = Effect.fn("telemetry.delete")(function* () {
  const c = yield* requestContext;

  const { telemetry, previousLogs } = yield* Effect.promise(() =>
    deleteTelemetry(c.var.db, c.var.workspace.id),
  );

  yield* Effect.promise(() => logsChanged(c, "settings.job_logs", previousLogs, telemetry.logs));

  return telemetry;
});

/** Sends a small test trace with the saved settings. */
const testTelemetrySettings = Effect.fn("telemetry.test")(function* () {
  const c = yield* requestContext;
  const result = yield* Effect.promise(() => testTelemetry(c.env, c.var.db, c.var.workspace.id));

  return yield* requirePresent(result, "TELEMETRY_NOT_CONFIGURED");
});

const getBucket = Effect.fn("log_bucket.get")(function* () {
  const c = yield* requestContext;

  return yield* Effect.promise(() => bucketView(c.var.db, c.var.workspace.id));
});

const putBucket = Effect.fn("log_bucket.save")(function* () {
  const c = yield* requestContext;
  const body = yield* parseBody(BucketBody, () => new AppError("BUCKET_INVALID"));
  const workspaceId = c.var.workspace.id;

  const result = yield* Effect.promise(() =>
    saveBucket(c.env, c.var.db, workspaceId, c.var.user!.id, body),
  ).pipe(Effect.flatMap(saved));

  yield* Effect.promise(() =>
    Promise.all([
      logsChanged(c, "settings.log_bucket", result.previousLogs, result.bucket.logs),
      destinationChanged(c, "bucket", result.bucket.bucket, result.changes),
    ]),
  );

  return result.bucket;
});

const deleteBucketSettings = Effect.fn("log_bucket.delete")(function* () {
  const c = yield* requestContext;

  const { bucket, previousLogs } = yield* Effect.promise(() =>
    deleteBucket(c.var.db, c.var.workspace.id),
  );

  yield* Effect.promise(() => logsChanged(c, "settings.log_bucket", previousLogs, bucket.logs));

  return bucket;
});

/** Writes a small test object with the saved settings. */
const testBucket = Effect.fn("log_bucket.test")(function* () {
  const c = yield* requestContext;

  const result = yield* Effect.promise(() =>
    testBucketSettings(c.env, c.var.db, c.var.workspace.id),
  );

  return yield* requirePresent(result, "BUCKET_NOT_CONFIGURED");
});

export const TelemetryLive = HttpApiBuilder.group(KinhinRelayApi, "telemetry", (handlers) =>
  handlers
    .handle("get", () => answerAppErrors(getTelemetry()))
    .handle("save", () => answerAppErrors(putTelemetry()))
    .handle("delete", () => answerAppErrors(deleteTelemetrySettings()))
    .handle("test", () => answerAppErrors(testTelemetrySettings()))
    .handle("getBucket", () => answerAppErrors(getBucket()))
    .handle("saveBucket", () => answerAppErrors(putBucket()))
    .handle("deleteBucket", () => answerAppErrors(deleteBucketSettings()))
    .handle("testBucket", () => answerAppErrors(testBucket())),
);
