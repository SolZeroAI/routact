import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { IDLE_LIMIT_MS, WATCH_INTERVAL_MS } from "../routing/container-runner.ts";

const github = vi.hoisted(() => ({
  generateJitConfig: vi.fn(),
  deleteRunner: vi.fn(),
  runnerBusy: vi.fn(),
  listOrgRunnerGroups: vi.fn(),
}));

vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));

vi.mock("../github/installations.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/installations.ts")>()),
  installationRunnerScope: async () => ({ kind: "org", org: "acme" }),
}));

vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  ...github,
}));

const { ContainerRunner } = await import("./container-runner.ts");

function fakeContainer() {
  return {
    running: false,
    images: { runner: "runner-image" },
    start: vi.fn(),
    setInactivityTimeout: vi.fn(async () => {}),
    monitor: vi.fn(() => new Promise<void>(() => {})),
    destroy: vi.fn(async () => {}),
  };
}

function memoryState(container: ReturnType<typeof fakeContainer>) {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;

  const storage = {
    get: async (key: string) => data.get(key),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === "string") data.set(key, value);
      else for (const [k, v] of Object.entries(key)) data.set(k, v);
    },
    delete: async (key: string) => data.delete(key),
    setAlarm: async (at: number) => {
      alarm = at;
    },
  };

  const ctx = { storage, container, waitUntil: () => {}, blockConcurrencyWhile: vi.fn() };

  return { data, alarm: () => alarm, ctx };
}

const work = { jobId: 42, installationId: 7, repo: "acme/app" };

describe("ContainerRunner", () => {
  let container: ReturnType<typeof fakeContainer>;
  let state: ReturnType<typeof memoryState>;
  let runner: InstanceType<typeof ContainerRunner>;

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});

    for (const fn of Object.values(github)) fn.mockReset();
    github.listOrgRunnerGroups.mockResolvedValue([]);
    github.generateJitConfig.mockResolvedValue({ runnerId: 5, encodedJitConfig: "jit" });
    container = fakeContainer();
    state = memoryState(container);
    runner = new ContainerRunner(state.ctx as never, { DB: {} } as unknown as Env);
  });

  test("launches a container that runs a one-job runner, then checks on it every minute", async () => {
    await runner.start(work);
    await runner.alarm();
    expect(container.start).toHaveBeenCalledWith(
      expect.objectContaining({ env: { RUNNER_JIT_CONFIG: "jit" } }),
    );
    expect(state.data.get("work")).toBeUndefined();
    expect(state.data.get("launched")).toMatchObject({ ...work, runnerId: 5 });
    expect(state.alarm()).toBeGreaterThan(Date.now() + WATCH_INTERVAL_MS - 1000);
  });

  test("a container that won't start has its runner removed again", async () => {
    container.start.mockImplementation(() => {
      throw new Error("no capacity");
    });

    await runner.start(work);
    await runner.alarm();
    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", { kind: "org", org: "acme" }, 5);
    expect(state.data.get("launched")).toBeUndefined();
  });

  test("a running container whose runner is busy is checked again later", async () => {
    container.running = true;
    github.runnerBusy.mockResolvedValue(true);
    state.data.set("launched", { ...work, runnerId: 5, startedAt: Date.now() });
    await runner.alarm();
    expect(container.destroy).not.toHaveBeenCalled();
    expect(state.data.get("launched")).toBeDefined();
  });

  test("an idle container past the limit is stopped and its runner removed", async () => {
    container.running = true;
    github.runnerBusy.mockResolvedValue(false);
    const startedAt = Date.now() - IDLE_LIMIT_MS - 1;
    state.data.set("launched", { ...work, runnerId: 5, startedAt });
    await runner.alarm();
    expect(container.destroy).toHaveBeenCalledWith("stop_idle");
    expect(github.deleteRunner).toHaveBeenCalledOnce();
    expect(state.data.get("launched")).toBeUndefined();
  });

  test("an exited container only has its runner cleaned up", async () => {
    state.data.set("launched", { ...work, runnerId: 5, startedAt: Date.now() });
    await runner.alarm();
    expect(container.destroy).not.toHaveBeenCalled();
    expect(github.runnerBusy).not.toHaveBeenCalled();
    expect(github.deleteRunner).toHaveBeenCalledOnce();
    expect(state.data.get("launched")).toBeUndefined();
  });

  test("a runner GitHub already removed isn't removed again", async () => {
    container.running = true;
    github.runnerBusy.mockResolvedValue(null);
    state.data.set("launched", { ...work, runnerId: 5, startedAt: Date.now() });
    await runner.alarm();
    expect(container.destroy).toHaveBeenCalledWith("stop_finished");
    expect(github.deleteRunner).not.toHaveBeenCalled();
  });
});
