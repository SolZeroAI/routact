import * as Effect from "effect/Effect";
import * as Scheduler from "effect/Scheduler";
import { expect, test } from "vitest";
import { runInObject } from "./run-effect.ts";

// Past Effect's op budget (2048), a fiber yields to its scheduler.
function longRun(order: string[]) {
  return Effect.forEach(
    Array.from({ length: 3000 }, (_, index) => index),
    (index) => Effect.sync(() => order.push(`step ${index}`)),
  );
}

test("Durable Object work yields on microtasks, so no timer runs in the middle of it", async () => {
  const order: string[] = [];
  setTimeout(() => order.push("timer"), 0);
  await runInObject(longRun(order));
  expect(order).not.toContain("timer");
});

test("a scheduler on timers, as Workers have by default, lets a timer in", async () => {
  const order: string[] = [];

  const timers = new Scheduler.MixedScheduler("async", (run) => {
    const timer = setTimeout(run, 0);

    return () => clearTimeout(timer);
  });

  setTimeout(() => order.push("timer"), 0);
  await Effect.runPromise(longRun(order).pipe(Effect.provideService(Scheduler.Scheduler, timers)));
  expect(order).toContain("timer");
});
