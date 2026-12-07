import * as Effect from "effect/Effect";
import * as Scheduler from "effect/Scheduler";

// A Durable Object keeps its input gate closed only while it waits on its own storage: any other
// wait, a timer included, lets the next call in. A fiber that runs past Effect's op budget yields
// to its scheduler, and the default one resumes it on a setTimeout(0) where there's no
// setImmediate (Workers), which would let a call in between two steps the object expects to run
// together. A microtask doesn't, so the objects' Effect work yields on microtasks.
const microtasks = new Scheduler.MixedScheduler("sync");

/** Runs a Durable Object's Effect work to a promise, yielding on microtasks (see above). */
export function runInObject<A, E>(work: Effect.Effect<A, E>): Promise<A> {
  return Effect.runPromise(work.pipe(Effect.provideService(Scheduler.Scheduler, microtasks)));
}
