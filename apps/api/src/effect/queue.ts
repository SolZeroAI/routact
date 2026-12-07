import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import type { Env } from "../env.ts";
import { createDb } from "../db/index.ts";
import { handleInstallationTaskBatch } from "../github/installation-tasks.ts";
import { INSTALLATION_TASK_QUEUE } from "../github/installation-queue.ts";
import { handleWebhookBatch } from "../ingest/webhook-queue.ts";
import { handleOperatorPingBatch } from "../operator/operator-pings.ts";
import { OPERATOR_PINGS_QUEUE } from "../operator/ping-queue.ts";
import { loadCatalog } from "../providers/catalog/provider-catalog.ts";
import { handleTelemetryBatch, TELEMETRY_QUEUE } from "../telemetry/export.ts";
import { handleJobLogBatch, JOB_LOG_QUEUE } from "../telemetry/logs.ts";
import { WorkerEnv } from "./worker-env.ts";

export type Consumer = (batch: MessageBatch, env: Env) => Promise<void>;

// SAFETY: each queue only ever carries the messages its consumer reads; the producers that send to
// it are typed with that message (installation-queue.ts, ping-queue.ts, export.ts, logs.ts).
const consumers: Record<string, Consumer> = {
  [INSTALLATION_TASK_QUEUE]: handleInstallationTaskBatch as Consumer,
  [TELEMETRY_QUEUE]: handleTelemetryBatch as Consumer,
  [JOB_LOG_QUEUE]: handleJobLogBatch as Consumer,
  [OPERATOR_PINGS_QUEUE]: handleOperatorPingBatch as Consumer,
};

// GitHub webhooks (and their dead letters) arrive on the queues no other consumer claims.
// SAFETY: only the ingress Worker (apps/webhooks) sends to those, with WebhookMessage bodies.
const webhooks = handleWebhookBatch as Consumer;

/** What consuming a batch needs: the work before any batch, and the consumer for each queue. */
export class QueueConsumers extends Context.Service<
  QueueConsumers,
  {
    readonly prepare: (env: Env) => Promise<void>;
    readonly consumerFor: (queue: string) => Consumer;
  }
>()("api/QueueConsumers") {}

// Webhooks, signal rollups and trace exports work out jobs' providers (environmentFor), so
// operator-added providers are loaded first, as for dashboard routes.
export const QueueConsumersLive = Layer.succeed(QueueConsumers, {
  prepare: async (env) => {
    await loadCatalog(createDb(env.DB));
  },
  consumerFor: (queue) => Record.get(consumers, queue).pipe(Option.getOrElse(() => webhooks)),
});

/**
 * Consumes one queue batch. A consumer that throws fails the batch, so the queue retries it.
 */
export const consumeBatch = Effect.fn("queue.consume")(function* (batch: MessageBatch) {
  const env = yield* WorkerEnv;
  const { prepare, consumerFor } = yield* QueueConsumers;

  yield* Effect.annotateCurrentSpan({ queue: batch.queue, messages: batch.messages.length });

  yield* Effect.promise(() => prepare(env));

  const consume = consumerFor(batch.queue);

  yield* Effect.promise(() => consume(batch, env));
});

/** The Worker's queue handler: runs consumeBatch with this invocation's bindings. */
export function handleQueue(batch: MessageBatch, env: Env) {
  const consumed = consumeBatch(batch).pipe(
    Effect.provideService(WorkerEnv, env),
    Effect.provide(QueueConsumersLive),
  );

  return Effect.runPromise(consumed);
}
