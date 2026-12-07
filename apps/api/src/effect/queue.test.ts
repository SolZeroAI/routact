import * as Effect from "effect/Effect";
import { describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { consumeBatch, QueueConsumers, QueueConsumersLive, type Consumer } from "./queue.ts";
import { WorkerEnv } from "./worker-env.ts";
import { INSTALLATION_TASK_QUEUE } from "../github/installation-queue.ts";

// SAFETY: the fake consumers below only pass the bindings along; none reads a binding.
const env = {} as Env;

function batchOn(queue: string): MessageBatch {
  return {
    queue,
    messages: [],
    metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
    retryAll: () => {},
    ackAll: () => {},
  };
}

function consumeWith(batch: MessageBatch, consume: Consumer) {
  const prepare = vi.fn(async () => {});

  const consumed = consumeBatch(batch).pipe(
    Effect.provideService(WorkerEnv, env),
    Effect.provideService(QueueConsumers, { prepare, consumerFor: () => consume }),
  );

  return { prepare, run: Effect.runPromise(consumed) };
}

describe("queue consumer", () => {
  test("prepares, then hands the batch to its consumer with the Worker's bindings", async () => {
    const batch = batchOn(INSTALLATION_TASK_QUEUE);
    const consume = vi.fn(async () => {});
    const { prepare, run } = consumeWith(batch, consume);
    await run;
    expect(prepare).toHaveBeenCalledWith(env);
    expect(consume).toHaveBeenCalledWith(batch, env);
  });

  test("a consumer that throws fails the batch with its error, so the queue retries it", async () => {
    const consume = vi.fn(async () => {
      throw new Error("D1 exploded");
    });

    await expect(consumeWith(batchOn("webhooks"), consume).run).rejects.toThrow("D1 exploded");
  });

  test("each queue has its own consumer, and any other queue carries GitHub webhooks", async () => {
    const consumers = await Effect.runPromise(
      Effect.service(QueueConsumers).pipe(Effect.provide(QueueConsumersLive)),
    );

    expect(consumers.consumerFor(INSTALLATION_TASK_QUEUE)).not.toBe(
      consumers.consumerFor("webhooks"),
    );
    expect(consumers.consumerFor("webhooks-dlq")).toBe(consumers.consumerFor("webhooks"));
  });
});
