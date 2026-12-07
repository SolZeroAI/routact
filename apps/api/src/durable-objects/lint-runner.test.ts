import { beforeEach, describe, expect, test, vi } from "vitest";
import type { Env } from "../env.ts";
import { GitHubAccessError } from "../github/github-api.ts";

const github = vi.hoisted(() => ({
  startCheckRun: vi.fn(),
  completeCheckRun: vi.fn(),
  pullRequestFiles: vi.fn(),
  repoTarball: vi.fn(),
}));

const app = vi.hoisted(() => ({
  checksAppToken: vi.fn(async () => "ghs_checks"),
  checksAppInstallationId: vi.fn(),
  loadRepoConfig: vi.fn(),
  recordRepoCheck: vi.fn(async () => {}),
}));

vi.mock("../github/repos-api.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github/repos-api.ts")>()),
  ...github,
}));

vi.mock("../checks/lint-check.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../checks/lint-check.ts")>()),
  checksAppToken: app.checksAppToken,
  checksAppInstallationId: app.checksAppInstallationId,
}));

vi.mock("../checks/repo-config.ts", () => ({ loadRepoConfig: app.loadRepoConfig }));

vi.mock("../checks/free-checks.ts", () => ({ recordRepoCheck: app.recordRepoCheck }));

const { LintRunner } = await import("./lint-runner.ts");

const passed = {
  tool: "actionlint",
  status: "passed",
  problems: [],
  total: { error: 0, warning: 0, notice: 0 },
  durationMs: 5,
};

function fakeContainer(answer: () => Response) {
  const port = {
    fetch: vi.fn(async (url: string) => (url.endsWith("/health") ? new Response("ok") : answer())),
  };

  const container = {
    running: false,
    images: { lint: "lint-image" },
    start: vi.fn(() => {
      container.running = true;
    }),
    getTcpPort: () => port,
    destroy: vi.fn(async () => {
      container.running = false;
    }),
  };

  return { container, port };
}

function runnerWith(container: ReturnType<typeof fakeContainer>["container"]) {
  const data = new Map<string, unknown>();

  const storage = {
    get: async (key: string) => data.get(key),
    put: async (entries: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(entries)) data.set(k, v);
    },
    delete: async (key: string) => data.delete(key),
    setAlarm: async () => {},
  };

  const env = { CONTAINER_RUNNER_ORGS: "acme", DB: {} } as unknown as Env;

  return { data, runner: new LintRunner({ storage, container } as never, env) };
}

const work = { installationId: 7, repo: "acme/app", headSha: "abc", pullRequest: 3 };

describe("LintRunner", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});

    for (const fn of [...Object.values(github), app.checksAppInstallationId, app.loadRepoConfig])
      fn.mockReset();
    github.startCheckRun.mockResolvedValue(11);
    github.completeCheckRun.mockResolvedValue(undefined);
    github.pullRequestFiles.mockResolvedValue([]);
    github.repoTarball.mockResolvedValue(new ReadableStream());
    app.loadRepoConfig.mockResolvedValue({
      kind: "config",
      lint: { tools: ["actionlint"], paths: ["."] },
    });
  });

  test("lints the commit, finishes each tool's check run and stops the container", async () => {
    const { container, port } = fakeContainer(() => Response.json({ results: [passed] }));
    const { runner, data } = runnerWith(container);
    await runner.start(work);
    await runner.alarm();
    expect(data.get("work")).toBeUndefined();
    expect(github.startCheckRun).toHaveBeenCalledOnce();
    expect(port.fetch).toHaveBeenCalledWith(
      "http://lint/lint?tools=actionlint&path=.",
      expect.objectContaining({ method: "POST" }),
    );
    expect(github.completeCheckRun).toHaveBeenCalledWith(
      "ghs_checks",
      "acme/app",
      11,
      expect.objectContaining({ conclusion: "success" }),
    );
    expect(app.recordRepoCheck).toHaveBeenCalledWith(
      expect.anything(),
      "acme/app",
      expect.objectContaining({ check: "Lint", conclusion: "success" }),
    );
    expect(container.destroy).toHaveBeenCalledOnce();
  });

  test("a repo without lint in its config gets nothing", async () => {
    app.loadRepoConfig.mockResolvedValue({ kind: "config" });
    const { container } = fakeContainer(() => Response.json({ results: [passed] }));
    const { runner } = runnerWith(container);
    await runner.start(work);
    await runner.alarm();
    expect(github.startCheckRun).not.toHaveBeenCalled();
    expect(container.start).not.toHaveBeenCalled();
  });

  test("a container that fails leaves each check run saying lint didn't run", async () => {
    const { container } = fakeContainer(() =>
      Response.json({ error: "out of memory" }, { status: 500 }),
    );

    const { runner } = runnerWith(container);
    await runner.start(work);
    await runner.alarm();
    expect(github.completeCheckRun).toHaveBeenCalledWith(
      "ghs_checks",
      "acme/app",
      11,
      expect.objectContaining({ conclusion: "neutral" }),
    );
    expect(app.recordRepoCheck).not.toHaveBeenCalled();
    expect(container.destroy).toHaveBeenCalledOnce();
  });

  test("a job reads the commit with its own token, then the Checks App's when GitHub refuses", async () => {
    app.checksAppInstallationId.mockResolvedValue(7);
    github.repoTarball
      .mockRejectedValueOnce(new GitHubAccessError("forbidden", 403))
      .mockResolvedValueOnce(new ReadableStream());
    const { container } = fakeContainer(() => Response.json({ results: [passed] }));
    const { runner } = runnerWith(container);
    const answer = await runner.lintJob(work, ["actionlint"], ["."], "ghs_job");
    expect(answer.result.ok).toBe(true);
    expect(answer.log).toMatchObject({ checksApp: true, codeRead: "checks" });
    expect(github.repoTarball.mock.calls.map(([token]) => token)).toEqual([
      "ghs_job",
      "ghs_checks",
    ]);
  });

  test("a job whose token can't read the code, without the Checks App, is told what to grant", async () => {
    app.checksAppInstallationId.mockRejectedValue(new Error("not installed"));
    github.repoTarball.mockRejectedValue(new GitHubAccessError("forbidden", 403));
    const { container } = fakeContainer(() => Response.json({ results: [passed] }));
    const { runner } = runnerWith(container);
    const answer = await runner.lintJob(work, ["actionlint"], ["."], "ghs_job");
    expect(answer.result).toMatchObject({ ok: false });
    expect(JSON.stringify(answer.result)).toContain("permissions: contents: read");
    expect(container.start).not.toHaveBeenCalled();
  });

  test("a job in an org without lint containers is refused", async () => {
    const { container } = fakeContainer(() => Response.json({ results: [passed] }));
    const { runner } = runnerWith(container);

    const answer = await runner.lintJob(
      { repo: "other/app", headSha: "abc" },
      ["actionlint"],
      ["."],
    );

    expect(answer.result).toMatchObject({ ok: false });
  });
});
