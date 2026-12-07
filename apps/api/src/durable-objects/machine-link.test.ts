import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { createTestEnv } from "../testing.ts";

// GitHub as the machine's runner sees it: tests set the answers.
const github = vi.hoisted(() => ({
  jobStatus: vi.fn(),
  runnerOnline: vi.fn(),
  deleteRunner: vi.fn(),
  mintMachineRunner: vi.fn(),
}));

// The machine events MachineLink logs to Activity.
const activity = vi.hoisted(() => ({ record: vi.fn() }));

vi.mock("../reports/activity.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reports/activity.ts")>()),
  recordMachineEvent: activity.record,
}));

vi.mock("../github/github-app.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-app.ts")>()),
  appInstallationToken: async () => "ghs_test",
}));

vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  workflowJobStatus: github.jobStatus,
}));

vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  runnerOnline: github.runnerOnline,
  deleteRunner: github.deleteRunner,
}));

vi.mock("../routing/machine-runner.ts", () => ({ mintMachineRunner: github.mintMachineRunner }));

const { MachineLink } = await import("./machine-link.ts");

function memoryCtx() {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;

  const storage = {
    get: async (key: string) => structuredClone(data.get(key)),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === "string") data.set(key, structuredClone(value));
      else for (const [k, v] of Object.entries(key)) data.set(k, structuredClone(v));
    },
    delete: async (keys: string | string[]) => {
      for (const key of [keys].flat()) data.delete(key);
    },
    list: async ({ prefix = "" }: { prefix?: string } = {}) =>
      new Map([...data].filter(([key]) => key.startsWith(prefix))),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
  };

  return { data, alarm: () => alarm, ctx: { storage, getWebSockets: () => [] } };
}

const runner = {
  machineId: "m1",
  installationId: 7,
  repo: "leonel/cabal",
  id: 99,
  scope: { kind: "repo", repo: "leonel/cabal" },
};

const sent = (rest: object = {}) => ({
  workspaceId: "w1",
  jobId: 42,
  sentAt: Date.now() - 120_000,
  runner,
  checkAt: Date.now() - 1,
  ...rest,
});

describe("MachineLink: jobs that never reach their runner", () => {
  let state: ReturnType<typeof memoryCtx>;
  let link: InstanceType<typeof MachineLink>;
  const requeueSent = vi.fn();

  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    github.jobStatus.mockReset().mockResolvedValue("queued");
    github.runnerOnline.mockReset().mockResolvedValue(false);
    github.deleteRunner.mockReset().mockResolvedValue(undefined);
    requeueSent.mockReset();

    const env = {
      ...(await createTestEnv()),
      ROUTER: { getByName: () => ({ requeueSent }) },
    } as unknown as Env;

    state = memoryCtx();
    link = new MachineLink(state.ctx as never, env);
  });

  test("a queued job whose runner isn't connected goes back to the Router", async () => {
    state.data.set("sent:r1", sent());
    state.data.set("hold:r1", { routeId: "r1" });
    await link.alarm();
    expect(github.deleteRunner).toHaveBeenCalledWith("ghs_test", runner.scope, 99);
    expect(requeueSent).toHaveBeenCalledWith("r1", 42, "m1");
    expect([...state.data.keys()]).toEqual([]);
  });

  test("a runner still connected to GitHub keeps the job", async () => {
    github.runnerOnline.mockResolvedValue(true);
    state.data.set("sent:r1", sent());
    await link.alarm();
    expect(requeueSent).not.toHaveBeenCalled();
    expect(state.data.get("sent:r1")).toMatchObject({ jobId: 42, checkAt: undefined });
  });

  test("a runner the machine says is over isn't asked about", async () => {
    state.data.set("sent:r1", sent({ runnerGone: true }));
    await link.alarm();
    expect(github.runnerOnline).not.toHaveBeenCalled();
    expect(requeueSent).toHaveBeenCalledWith("r1", 42, "m1");
  });

  test("a job that started stays where it is", async () => {
    github.jobStatus.mockResolvedValue("in_progress");
    state.data.set("sent:r1", sent({ runnerGone: true }));
    await link.alarm();
    expect(github.deleteRunner).not.toHaveBeenCalled();
    expect(requeueSent).not.toHaveBeenCalled();
    expect(state.data.has("sent:r1")).toBe(false);
  });

  test("a runner GitHub won't remove may have just taken the job: look again later", async () => {
    github.deleteRunner.mockRejectedValue(new Error("DELETE failed with 422"));
    state.data.set("sent:r1", sent());
    await link.alarm();
    expect(requeueSent).not.toHaveBeenCalled();
    const kept = state.data.get("sent:r1") as { checkAt: number };
    expect(kept.checkAt).toBeGreaterThan(Date.now());
    expect(state.alarm()).toBe(kept.checkAt);
  });

  test("a check that isn't due waits for its time", async () => {
    const checkAt = Date.now() + 30_000;
    state.data.set("sent:r1", sent({ checkAt }));
    await link.alarm();
    expect(github.jobStatus).not.toHaveBeenCalled();
    expect(state.alarm()).toBe(checkAt);
  });
});

describe("MachineLink: jobs waiting for a slot", () => {
  const socket = (hearsWaiting?: boolean) => ({
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    deserializeAttachment: () => ({
      machineId: "m1",
      connectedAt: Date.now(),
      lastHeardAt: Date.now(),
      hello: { os: "macos", arch: "arm64", runnerVersion: "2.330.0", slots: 2, hearsWaiting },
    }),
  });

  async function linkWith(ws: ReturnType<typeof socket>) {
    const state = memoryCtx();
    const ctx = { ...state.ctx, getWebSockets: () => [ws] };

    return { state, link: new MachineLink(ctx as never, (await createTestEnv()) as never) };
  }

  const jobs = (...since: number[]) => since.map((at) => ({ repo: "acme/app", since: at }));

  const frames = (ws: ReturnType<typeof socket>) =>
    ws.send.mock.calls.map(([frame]) => JSON.parse(frame as string));

  test("the CLI hears the total over every workspace, down to 0", async () => {
    const ws = socket(true);
    const { state, link } = await linkWith(ws);
    await link.setWaiting("w1", jobs(3, 1));
    await link.setWaiting("w2", jobs(2));
    await link.setWaiting("w1", []);
    expect(frames(ws).map((frame) => frame.jobs)).toEqual([2, 3, 1]);
    // Longest waiting first, over both workspaces.
    expect(frames(ws)[1].queue.map((queued: { since: number }) => queued.since)).toEqual([1, 2, 3]);
    expect([...state.data.keys()]).toEqual(["waiting:w2"]);
  });

  test("the CLI hears jobs that went elsewhere in the last hour", async () => {
    const ws = socket(true);
    const { state, link } = await linkWith(ws);
    const now = Date.now();
    state.data.set("spilled", [now - 2 * 60 * 60_000, now - 60_000]);
    await link.spilled(now);
    expect(frames(ws).at(-1)).toMatchObject({ jobs: 0, queue: [], spilled: [now - 60_000, now] });
    expect(state.data.get("spilled")).toEqual([now - 60_000, now]);
  });

  test("a CLI that doesn't read waiting isn't told", async () => {
    const ws = socket();
    const { link } = await linkWith(ws);
    await link.setWaiting("w1", jobs(1, 2));
    await link.spilled(Date.now());
    expect(ws.send).not.toHaveBeenCalled();
  });
});

describe("MachineLink: sockets the gateway closed", () => {
  // A socket whose machine never answers a close: it stays listed, as Cloudflare keeps it.
  function socket(lastHeardAt: number) {
    let session: object = {
      machineId: "m1",
      connectedAt: lastHeardAt,
      lastHeardAt,
      hello: { os: "macos", arch: "arm64", runnerVersion: "2.330.0" },
    };

    return {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn(),
      deserializeAttachment: () => structuredClone(session),
      serializeAttachment: (next: object) => {
        session = structuredClone(next);
      },
    };
  }

  type Socket = ReturnType<typeof socket>;

  async function linkWith(sockets: Socket[]) {
    const state = memoryCtx();
    const ctx = { ...state.ctx, getWebSockets: () => sockets };

    return new MachineLink(ctx as never, (await createTestEnv()) as never);
  }

  const reasons = () =>
    activity.record.mock.calls.map(
      ([, , event]) => (event as { data: { reason?: string } }).data.reason,
    );

  beforeEach(() => {
    activity.record.mockReset();
  });

  test("a silent socket is logged as stopped responding once, however often the alarm runs", async () => {
    const ws = socket(Date.now() - 120_000);
    const link = await linkWith([ws]);
    await link.alarm();
    await link.alarm();
    await link.alarm();
    expect(reasons()).toEqual(["timeout"]);
    expect(ws.close).toHaveBeenCalledTimes(1);
  });

  test("a replaced socket that never answers isn't logged, while the live one keeps the alarm going", async () => {
    const old = socket(Date.now() - 120_000);
    old.serializeAttachment({ ...old.deserializeAttachment(), closedAt: Date.now() - 60_000 });
    const live = socket(Date.now());
    const link = await linkWith([old, live]);
    await link.alarm();
    await link.alarm();
    expect(reasons()).toEqual([]);
    expect(old.close).not.toHaveBeenCalled();
    expect(await link.status()).toMatchObject({ online: true });
  });

  test("the close that finally ends a socket the gateway closed isn't logged", async () => {
    const ws = socket(Date.now() - 120_000);
    const link = await linkWith([ws]);
    await link.alarm();
    await link.webSocketClose(ws as never, 1006, "");
    expect(reasons()).toEqual(["timeout"]);
  });

  test("the machine's own close is logged", async () => {
    const ws = socket(Date.now());
    const link = await linkWith([ws]);
    await link.webSocketClose(ws as never, 1000, "bye");
    expect(reasons()).toEqual(["closed"]);
  });

  test("a socket the gateway closed is offline and ignores what it still sends", async () => {
    const ws = socket(Date.now() - 60_000);
    ws.serializeAttachment({ ...ws.deserializeAttachment(), closedAt: Date.now() });
    const before = ws.deserializeAttachment();
    const link = await linkWith([ws]);
    expect(await link.status()).toMatchObject({ online: false });
    await link.webSocketMessage(
      ws as never,
      JSON.stringify({ v: 1, type: "status", state: "idle" }),
    );
    expect(ws.deserializeAttachment()).toEqual(before);
    expect(activity.record).not.toHaveBeenCalled();
  });
});

describe("MachineLink: sending a route's job to the machine", () => {
  function socket(hello: object | undefined) {
    const session = { machineId: "m1", connectedAt: Date.now(), lastHeardAt: Date.now(), hello };

    return {
      readyState: WebSocket.OPEN,
      send: vi.fn(),
      close: vi.fn(),
      deserializeAttachment: () => structuredClone(session),
      serializeAttachment: () => {},
    };
  }

  const route = {
    id: "r1",
    machineId: "m1",
    machineName: "mac",
    repo: "leonel/cabal",
    installationId: 7,
    runAttempt: 1,
    jobId: 42,
    os: "macos",
  };

  const work = { route, workspaceId: "w1" } as never;
  const macos = { os: "macos", arch: "arm64", runnerVersion: "2.330.0" };

  async function linkWith(sockets: ReturnType<typeof socket>[]) {
    const state = memoryCtx();
    const ctx = { ...state.ctx, getWebSockets: () => sockets };

    return { state, link: new MachineLink(ctx as never, (await createTestEnv()) as never) };
  }

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    github.mintMachineRunner.mockReset().mockResolvedValue({
      jit: { encodedJitConfig: "jit", runnerId: 99 },
      scope: { kind: "repo", repo: "leonel/cabal" },
    });
  });

  test("mints a runner, sends it in a run message and keeps the route", async () => {
    const ws = socket(macos);
    const { state, link } = await linkWith([ws]);
    expect(await link.run(work)).toBe("sent");
    expect(JSON.parse(ws.send.mock.calls[0]![0])).toMatchObject({
      type: "run",
      routeId: "r1",
      jitConfig: "jit",
    });
    expect(state.data.get("sent:r1")).toMatchObject({ jobId: 42, runner: { id: 99 } });
  });

  test("a redelivered route for the same job isn't sent twice", async () => {
    const ws = socket(macos);
    const { link } = await linkWith([ws]);
    await link.run(work);
    expect(await link.run(work)).toBe("already_sent");
    expect(github.mintMachineRunner).toHaveBeenCalledOnce();
  });

  test("a machine with no live socket is offline", async () => {
    const { link } = await linkWith([]);
    expect(await link.run(work)).toBe("offline");
  });

  test("a machine that can't run the job where it was routed isn't sent it", async () => {
    const { state, link } = await linkWith([socket({ ...macos, os: "linux" })]);
    expect(await link.run(work)).toBe("wrong_place");
    expect(state.data.get("sent:r1")).toBeUndefined();
  });

  test("a runner that can't be minted lets a retry of the webhook try again", async () => {
    github.mintMachineRunner.mockRejectedValue(new Error("GitHub is down"));
    const { state, link } = await linkWith([socket(macos)]);
    await expect(link.run(work)).rejects.toThrow("GitHub is down");
    expect(state.data.get("sent:r1")).toBeUndefined();
  });
});
