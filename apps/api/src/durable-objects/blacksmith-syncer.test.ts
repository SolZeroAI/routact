import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CliRequest } from "@kinhin-relay/blacksmith-cli/protocol";
import type { Env } from "../env.ts";
import { blacksmithSyncer } from "../effect/blacksmith-syncer.ts";
import { BlacksmithSyncer } from "./blacksmith-syncer.ts";

afterEach(() => vi.useRealTimers());

test("a run that never answers fails before the queue's 15-minute limit", async () => {
  vi.useFakeTimers();

  const env = {
    BLACKSMITH_SYNCER: {
      idFromName: () => "id",
      get: () => ({ run: () => new Promise(() => {}) }),
    },
  } as unknown as Env;

  const run = blacksmithSyncer(env, "w1")!({ kind: "usage" } as never);
  const failed = expect(run).rejects.toThrow("didn't answer within 720s");
  await vi.advanceTimersByTimeAsync(12 * 60_000);
  await failed;
});

const request: CliRequest = { kind: "verify", organization: "acme", token: "bs_test" };

function syncerWith(answer: () => Promise<Response>, withContainer = true) {
  const port = {
    fetch: vi.fn(async (url: string) => (url.endsWith("/health") ? new Response("ok") : answer())),
  };

  const container = {
    running: false,
    images: { blacksmith: "blacksmith-image" },
    start: vi.fn(() => {
      container.running = true;
    }),
    getTcpPort: () => port,
    destroy: vi.fn(async () => {
      container.running = false;
    }),
  };

  const ctx = { container: withContainer ? container : undefined };

  return { container, syncer: new BlacksmithSyncer(ctx as never, {} as Env) };
}

describe("BlacksmithSyncer", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  test("starts the container, runs the CLI and stops the container again", async () => {
    const { container, syncer } = syncerWith(async () =>
      Response.json({ ok: true, usage: [], jobPages: [] }),
    );

    expect(await syncer.run(request)).toEqual({ ok: true, usage: [], jobPages: [] });
    expect(container.start).toHaveBeenCalledOnce();
    expect(container.destroy).toHaveBeenCalledOnce();
  });

  test("a failing container is the answer, and is stopped anyway", async () => {
    const { container, syncer } = syncerWith(async () => {
      throw new Error("connection reset");
    });

    expect(await syncer.run(request)).toEqual({
      ok: false,
      reason: "error",
      message: "the Blacksmith container failed: connection reset",
    });
    expect(container.destroy).toHaveBeenCalledOnce();
  });

  test("runs go one at a time", async () => {
    let release = () => {};

    const first = new Promise<Response>((resolve) => {
      release = () => resolve(Response.json({ ok: true, usage: [], jobPages: [] }));
    });

    const { container, syncer } = syncerWith(() => first);
    const runs = [syncer.run(request), syncer.run(request)];
    await vi.waitFor(() => expect(container.start).toHaveBeenCalledOnce());
    expect(container.destroy).not.toHaveBeenCalled();
    release();
    await Promise.all(runs);
    expect(container.start).toHaveBeenCalledTimes(2);
  });

  test("without a container the answer says so", async () => {
    const { syncer } = syncerWith(async () => new Response(), false);
    expect(await syncer.run(request)).toMatchObject({ message: "no container is configured" });
  });
});
