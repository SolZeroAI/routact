// Pins how a pick runner behaves, through the Durable Object: what it answers a claimed relay
// with, when it starts a replacement, and what it cleans up. GitHub, D1 and the Router are fakes.
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { GitHubError } from "../github/github-api.ts";
import { MAX_ATTEMPTS, RECHECK_AFTER_MS } from "../routing/pick-attempts.ts";
import { createTestEnv } from "../testing.ts";

const fakes = vi.hoisted(() => ({
  token: vi.fn(async () => "ghs_test"),
  scope: vi.fn(async () => ({ kind: "org", org: "acme" })),
  mint: vi.fn(),
  startedJobStatus: vi.fn(),
  workflowJobStatus: vi.fn(),
  deleteRunner: vi.fn(async () => {}),
  findInstallationAndWorkspace: vi.fn(),
  findRepo: vi.fn(),
  recordPick: vi.fn(async () => {}),
  nativeVerdict: vi.fn(),
  route: vi.fn(),
  lintJob: vi.fn(),
  createCheckRun: vi.fn(async () => {}),
  groupAccess: vi.fn(),
  groupBlocksRepo: vi.fn(),
}));

const runner = vi.hoisted(() => ({
  request: null as unknown,
  message: {} as Record<string, unknown>,
  openSession: vi.fn(async () => {}),
  closeSession: vi.fn(async () => {}),
  complete: vi.fn(async () => {}),
}));

vi.mock("../github/workspace-token.ts", () => ({ workspaceInstallationToken: fakes.token }));

vi.mock("../github/installations.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/installations.ts")>()),
  installationRunnerScope: fakes.scope,
  findInstallationAndWorkspace: fakes.findInstallationAndWorkspace,
}));

vi.mock("../github/repositories.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/repositories.ts")>()),
  findRepo: fakes.findRepo,
}));

vi.mock("../routing/repo-runner.ts", () => ({ mintRepoFirst: fakes.mint }));

vi.mock("../ingest/jobs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ingest/jobs.ts")>()),
  startedJobStatus: fakes.startedJobStatus,
}));

vi.mock("../github/actions-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/actions-api.ts")>()),
  workflowJobStatus: fakes.workflowJobStatus,
  runAttemptTriggeringActor: async () => null,
}));

vi.mock("../github/runners-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/runners-api.ts")>()),
  deleteRunner: fakes.deleteRunner,
}));

vi.mock("../github/repos-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/repos-api.ts")>()),
  createCheckRun: fakes.createCheckRun,
}));

vi.mock("../github/github-runners.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/github-runners.ts")>()),
  fetchOneGroupAccess: fakes.groupAccess,
  groupBlocksRepo: fakes.groupBlocksRepo,
}));

vi.mock("../routing/route-decisions.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/route-decisions.ts")>()),
  recordPick: fakes.recordPick,
}));

vi.mock("../checks/native-checks.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../checks/native-checks.ts")>()),
  nativeVerdict: fakes.nativeVerdict,
}));

vi.mock("../reports/evaluations.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reports/evaluations.ts")>()),
  evaluationRunner: async () => null,
}));

vi.mock("../routing/retries.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/retries.ts")>()),
  retryOf: async () => null,
}));

vi.mock("../routing/auto-jobs.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/auto-jobs.ts")>()),
  touchPinnedJob: async () => {},
  autoPick: async () => null,
}));

vi.mock("../routing/route-check.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/route-check.ts")>()),
  routeCheckTarget: () => null,
}));

vi.mock("../routing/runner-protocol.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/runner-protocol.ts")>()),
  decodeJitConfig: () => ({}),
  latestRunnerVersion: async () => "2.338.2",
  waitForJob: async () => runner.request,
  RunnerClient: class {
    openSession = runner.openSession;
    closeSession = runner.closeSession;
    claim = async () => ({ message: runner.message, token: "job", serviceUrl: "" });
    complete = runner.complete;
  },
}));

const { PickRunner } = await import("./pick-runner.ts");

// A relay job's message: the github context the pick reads its repo and run from.
const relayMessage = {
  jobId: "job-1",
  jobDisplayName: "relay",
  plan: { planId: "plan" },
  steps: [],
  contextData: {
    github: {
      t: 2,
      d: [
        { k: "repository", v: "acme/app" },
        { k: "run_id", v: "9" },
        { k: "run_attempt", v: "1" },
        { k: "workflow", v: "CI" },
        { k: "actor", v: "octocat" },
        { k: "actor_id", v: "1" },
        { k: "triggering_actor", v: "octocat" },
      ],
    },
  },
};

function memoryState() {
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

  return { data, alarm: () => alarm, ctx: { storage, waitUntil: () => {} } };
}

const work = { jobId: 42, installationId: 7, repo: "acme/app", workspaceId: "w1" };

const fakeBindings = {
  ROUTER: { getByName: () => ({ route: fakes.route }) },
  LINT_RUNNER: { getByName: () => ({ lintJob: fakes.lintJob }) },
};

function minted() {
  return {
    jit: { encodedJitConfig: "jit", runnerId: 5, labels: ["kinhin-relay"] },
    scope: { kind: "repo", repo: "acme/app" },
  };
}

describe("PickRunner", () => {
  let state: ReturnType<typeof memoryState>;
  let pick: InstanceType<typeof PickRunner>;

  beforeEach(async () => {
    for (const level of ["log", "warn", "error"] as const)
      vi.spyOn(console, level).mockImplementation(() => {});

    for (const fn of [...Object.values(fakes), runner.complete, runner.closeSession])
      fn.mockClear();
    fakes.mint.mockReset().mockResolvedValue(minted());
    fakes.startedJobStatus.mockReset().mockResolvedValue(null);
    fakes.workflowJobStatus.mockReset().mockResolvedValue("queued");
    fakes.nativeVerdict.mockReset().mockResolvedValue(null);
    fakes.findInstallationAndWorkspace.mockReset().mockResolvedValue({
      installation: { id: 7, suspendedAt: null },
      workspaceId: "w1",
    });
    fakes.findRepo.mockReset().mockResolvedValue({ id: 1, private: false });
    fakes.route.mockReset().mockResolvedValue({
      runner: "ubuntu-latest",
      step: "github",
      skipped: [],
      notInOrder: [],
    });
    runner.request = { messageId: 1 };
    runner.message = relayMessage;
    state = memoryState();
    const env = { ...(await createTestEnv()), ...fakeBindings } as unknown as Env;
    pick = new PickRunner(state.ctx as never, env);
  });

  test("starts once per job, and is active until its runner is done", async () => {
    fakes.startedJobStatus.mockResolvedValue("in_progress");
    await pick.start(work);
    await pick.start({ ...work, jobId: 43 });
    expect(state.data.get("work")).toEqual(work);
    expect(await pick.active()).toBe(true);
    await pick.alarm();
    expect(await pick.active()).toBe(false);
  });

  test("answers a claimed relay with the Router's runner and records the pick", async () => {
    await pick.start(work);
    await pick.alarm();
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "succeeded", {
      outputs: { runner: "ubuntu-latest" },
    });
    expect(fakes.recordPick).toHaveBeenCalledOnce();
    // GitHub removes a runner once its job is done.
    expect(fakes.deleteRunner).not.toHaveBeenCalled();
    expect(runner.closeSession).toHaveBeenCalledOnce();
  });

  test("fails a relay the Router has no runner for, with the reason", async () => {
    fakes.route.mockResolvedValue({ runner: null, reason: "No runner: nothing fits", skipped: [] });
    await pick.start(work);
    await pick.alarm();
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
      error: "No runner: nothing fits",
    });
  });

  test("fails a relay of a repo Kinhin Relay can't see, without asking the Router", async () => {
    fakes.findRepo.mockResolvedValue(undefined);
    await pick.start(work);
    await pick.alarm();
    expect(fakes.route).not.toHaveBeenCalled();
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "failed", {
      error: expect.stringContaining("doesn't have access to acme/app"),
    });
  });

  test("answers a native check itself instead of routing it", async () => {
    fakes.nativeVerdict.mockResolvedValue({ checks: ["lint"], result: { ok: true } });
    await pick.start(work);
    await pick.alarm();
    expect(fakes.route).not.toHaveBeenCalled();
    expect(runner.complete).toHaveBeenCalledWith(expect.anything(), "succeeded", {
      error: undefined,
      annotations: undefined,
    });
  });

  test("with no job offered, removes its runner and starts a replacement for a job still queued", async () => {
    runner.request = null;
    await pick.start(work);
    await pick.alarm();
    expect(runner.complete).not.toHaveBeenCalled();
    expect(fakes.deleteRunner).toHaveBeenCalledWith("ghs_test", minted().scope, 5);
    expect(state.data.get("work")).toEqual(work);
    expect(state.data.get("attempt")).toBe(2);
    expect(state.alarm()).toBeGreaterThanOrEqual(Date.now() + RECHECK_AFTER_MS - 1000);
  });

  test("a replacement first checks the job still needs a runner", async () => {
    runner.request = null;
    await pick.start(work);
    await pick.alarm();
    fakes.startedJobStatus.mockResolvedValue("in_progress");
    await pick.alarm();
    expect(fakes.mint).toHaveBeenCalledOnce();
    expect(state.data.get("work")).toBeUndefined();
  });

  test("a job that started elsewhere needs no replacement", async () => {
    runner.request = null;
    fakes.startedJobStatus.mockResolvedValue("in_progress");
    await pick.start(work);
    await pick.alarm();
    expect(state.data.get("work")).toBeUndefined();
  });

  test("GitHub failing on its side is retried on the same attempt", async () => {
    fakes.mint.mockRejectedValue(new GitHubError(502, "Bad Gateway"));
    await pick.start(work);
    await pick.alarm();
    expect(state.data.get("work")).toEqual(work);
    expect(state.data.get("attempt")).toBe(1);
    expect(state.data.get("transientRetries")).toBe(1);
  });

  test("a repo the org's Default group leaves out gets no more runners, and says why", async () => {
    fakes.findRepo.mockResolvedValue({ id: 1, private: true });
    fakes.groupAccess.mockResolvedValue({ visibility: "selected", repositories: [] });
    fakes.groupBlocksRepo.mockReturnValue("not_selected");
    fakes.mint.mockImplementation(async (_token, _repo, _runner, options) => {
      await options.beforeFallback?.({ kind: "org", org: "acme" });

      return minted();
    });

    await pick.start(work);
    await pick.alarm();
    expect(state.data.get("attempt")).toBe(MAX_ATTEMPTS);
    expect(runner.complete).not.toHaveBeenCalled();
    expect(state.data.get("work")).toBeUndefined();
  });

  test("rescue starts another runner unless one is active or the attempts are used up", async () => {
    fakes.startedJobStatus.mockResolvedValue("in_progress");
    await pick.start(work);
    expect(await pick.rescue(work)).toBe("active");
    await pick.alarm();
    expect(await pick.rescue(work)).toBe("rescued");
    expect(state.data.get("attempt")).toBe(2);
    state.data.delete("work");
    state.data.set("attempt", MAX_ATTEMPTS);
    expect(await pick.rescue(work)).toBe("exhausted");
  });
});
