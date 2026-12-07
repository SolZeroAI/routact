import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** The storage of the Durable Object whose work is running, provided per call. */
export class DurableStorage extends Context.Service<DurableStorage, DurableObjectStorage>()(
  "api/DurableStorage",
) {}

/** The value stored under `key`, or undefined. */
export function stored<A>(key: string) {
  return Effect.service(DurableStorage).pipe(
    Effect.flatMap((storage) => Effect.promise(() => storage.get<A>(key))),
  );
}

/** What the Durable Objects keep in storage: structured-clone values, as plain data. */
type Stored = string | number | boolean | null | object;

/** Stores each entry under its key. */
export function store<A extends Readonly<Record<string, Stored>>>(entries: A) {
  return Effect.service(DurableStorage).pipe(
    Effect.flatMap((storage) => Effect.promise(() => storage.put(entries))),
  );
}

/** Wakes the Durable Object at `at` (epoch ms). */
export function wakeAt(at: number) {
  return Effect.service(DurableStorage).pipe(
    Effect.flatMap((storage) => Effect.promise(() => storage.setAlarm(at))),
  );
}

/** Deletes what is stored under `key`. */
export function forget(key: string) {
  return Effect.service(DurableStorage).pipe(
    Effect.flatMap((storage) => Effect.promise(() => storage.delete(key))),
  );
}

/** Deletes what is stored under each of `keys`, in one call. */
export function forgetAll(keys: string[]) {
  return Effect.service(DurableStorage).pipe(
    Effect.flatMap((storage) => Effect.promise(() => storage.delete(keys))),
  );
}
