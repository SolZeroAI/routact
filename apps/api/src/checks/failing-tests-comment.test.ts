import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { WebhookMessage } from "@kinhin-relay/github-webhooks";
import { createDb, schema } from "../db/index.ts";
import type { Env } from "../env.ts";
import { clearInstallationTokens, keepInstallationToken } from "../github/github-app.ts";
import { clearListedPages } from "../github/github-api.ts";
import * as testing from "../testing.ts";
import { forgetRefusedComments, updateFailingTestsComment } from "./failing-tests-comment.ts";

type RunMessage = Extract<WebhookMessage, { event: "workflow_run" }>;

const INSTALLATION = 41;
let env: Env;

beforeEach(async () => {
  env = await testing.createTestEnv();
  await createDb(env.DB)
    .insert(schema.githubInstallation)
    .values({ id: INSTALLATION, accountId: 1, accountLogin: "acme", accountType: "Organization" });
  keepInstallationToken(INSTALLATION, { token: "ghs_test", expiresAt: Date.now() + 3_600_000 });
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearInstallationTokens();
  clearListedPages();
  forgetRefusedComments();
});

function runMessage(
  run: { id: number; sha: string; conclusion: string },
  fork?: { owner: string; pullRequest: null },
): RunMessage {
  return {
    event: "workflow_run",
    deliveryId: `d${run.id}`,
    action: "completed",
    installationId: INSTALLATION,
    receivedAt: new Date().toISOString(),
    repository: { id: 9, fullName: "acme/app" },
    run: {
      id: run.id,
      runAttempt: 1,
      workflowName: "CI",
      workflowId: 100,
      workflowPath: ".github/workflows/ci.yml",
      defaultBranch: "main",
      displayTitle: "feat: thing",
      event: "pull_request",
      actorLogin: "dev",
      startedBy: null,
      triggeredBy: null,
      headBranch: "feat",
      headOwner: fork?.owner ?? "acme",
      headSha: run.sha,
      pullRequestNumber: fork ? fork.pullRequest : 5,
      headCommitMessage: null,
      status: "completed",
      conclusion: run.conclusion,
      htmlUrl: null,
      runStartedAt: null,
      updatedAt: new Date().toISOString(),
    },
  };
}

// GitHub, answering for one failed job whose annotations name `tests`.
function stubGitHub({
  tests = [] as string[],
  commentStatus = 201,
  openPulls = {} as Record<string, number>,
} = {}) {
  const calls: { method: string; path: string; body: string }[] = [];
  vi.stubGlobal("fetch", async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    calls.push({ method, path: url.pathname, body: String(init.body ?? "") });
    const path = url.pathname;

    if (path.endsWith("/pulls")) {
      const number = openPulls[url.searchParams.get("head") ?? ""];

      return Response.json(number ? [{ number }] : []);
    }

    if (path === "/rate_limit")
      return Response.json({
        resources: { core: { limit: 5000, used: 0, remaining: 5000, reset: 0 } },
      });

    if (path.endsWith("/jobs"))
      return Response.json({
        jobs: [
          {
            id: 77,
            name: "Unit tests",
            conclusion: tests.length ? "failure" : "success",
            labels: [],
          },
        ],
      });

    if (path.endsWith("/annotations"))
      return Response.json(
        tests.map((title) => ({ annotation_level: "failure", path: "test/a.spec.ts", title })),
      );

    if (path.endsWith("/logs")) return new Response("", { status: 404 });

    if (path.includes("/contents/")) return new Response("", { status: 404 });

    if (path.includes("/comments"))
      return commentStatus < 300
        ? Response.json({ id: 555 }, { status: commentStatus })
        : Response.json(
            { message: "Resource not accessible by integration" },
            { status: commentStatus },
          );
    throw new Error(`unexpected ${method} ${path}`);
  });

  return calls;
}

const commentCalls = (calls: ReturnType<typeof stubGitHub>) =>
  calls.filter((call) => call.path.includes("/comments"));

describe("updateFailingTestsComment", () => {
  test("finds a fork's pull request by its head branch and comments on it", async () => {
    const calls = stubGitHub({
      tests: ["test/a.spec.ts > one"],
      openPulls: { "contributor:feat": 8 },
    });

    await updateFailingTestsComment(
      env,
      runMessage(
        { id: 1, sha: "aaa1111", conclusion: "failure" },
        { owner: "contributor", pullRequest: null },
      ),
    );
    expect(calls[0]).toMatchObject({ method: "GET", path: "/repos/acme/app/pulls" });
    const [post] = commentCalls(calls);
    expect(post).toMatchObject({ method: "POST", path: "/repos/acme/app/issues/8/comments" });
  });

  test("stops when a fork's branch has no open pull request", async () => {
    const calls = stubGitHub({ tests: ["test/a.spec.ts > one"] });
    await updateFailingTestsComment(
      env,
      runMessage(
        { id: 1, sha: "aaa1111", conclusion: "failure" },
        { owner: "contributor", pullRequest: null },
      ),
    );
    expect(calls.map((call) => call.path)).toEqual(["/repos/acme/app/pulls"]);
  });

  test("ignores a run on the repo's own branch with no pull request", async () => {
    const calls = stubGitHub({ tests: ["test/a.spec.ts > one"] });
    await updateFailingTestsComment(
      env,
      runMessage(
        { id: 1, sha: "aaa1111", conclusion: "failure" },
        { owner: "acme", pullRequest: null },
      ),
    );
    expect(calls).toEqual([]);
  });

  test("leaves a green pull request alone", async () => {
    const calls = stubGitHub();
    await updateFailingTestsComment(env, runMessage({ id: 1, sha: "aaa", conclusion: "success" }));
    expect(calls).toEqual([]);
  });

  test("posts once on a failing test, then edits it as tests get fixed", async () => {
    let calls = stubGitHub({ tests: ["test/a.spec.ts > one", "test/a.spec.ts > two"] });
    await updateFailingTestsComment(
      env,
      runMessage({ id: 1, sha: "aaa1111", conclusion: "failure" }),
    );
    const [post] = commentCalls(calls);
    expect(post).toMatchObject({ method: "POST", path: "/repos/acme/app/issues/5/comments" });
    expect(JSON.parse(post!.body).body).toContain("**2 failing tests**");

    calls = stubGitHub({ tests: ["test/a.spec.ts > two"] });
    await updateFailingTestsComment(
      env,
      runMessage({ id: 2, sha: "bbb2222", conclusion: "failure" }),
    );
    const [edit] = commentCalls(calls);
    expect(edit).toMatchObject({ method: "PATCH", path: "/repos/acme/app/issues/comments/555" });
    expect(JSON.parse(edit!.body).body).toContain("| ~~`test/a.spec.ts > one`~~ |");

    calls = stubGitHub();
    await updateFailingTestsComment(
      env,
      runMessage({ id: 3, sha: "ccc3333", conclusion: "success" }),
    );
    expect(JSON.parse(commentCalls(calls)[0]!.body).body).toContain(
      "**All tests pass** as of ccc3333",
    );

    // A late delivery of an older run changes nothing.
    calls = stubGitHub({ tests: ["test/a.spec.ts > one"] });
    await updateFailingTestsComment(
      env,
      runMessage({ id: 2, sha: "bbb2222", conclusion: "failure" }),
    );
    expect(calls).toEqual([]);
  });

  test("stops asking an installation that hasn't granted the permission", async () => {
    let calls = stubGitHub({ tests: ["test/a.spec.ts > one"], commentStatus: 403 });
    await updateFailingTestsComment(env, runMessage({ id: 1, sha: "aaa", conclusion: "failure" }));
    expect(commentCalls(calls)).toHaveLength(1);

    calls = stubGitHub({ tests: ["test/a.spec.ts > one"], commentStatus: 403 });
    await updateFailingTestsComment(env, runMessage({ id: 2, sha: "bbb", conclusion: "failure" }));
    expect(calls).toEqual([]);
  });

  test("doesn't post again after someone deleted the comment", async () => {
    stubGitHub({ tests: ["test/a.spec.ts > one"] });
    await updateFailingTestsComment(env, runMessage({ id: 1, sha: "aaa", conclusion: "failure" }));
    let calls = stubGitHub({ tests: ["test/a.spec.ts > two"], commentStatus: 404 });
    await updateFailingTestsComment(env, runMessage({ id: 2, sha: "bbb", conclusion: "failure" }));
    expect(commentCalls(calls)).toHaveLength(1);
    calls = stubGitHub({ tests: ["test/a.spec.ts > three"] });
    await updateFailingTestsComment(env, runMessage({ id: 3, sha: "ccc", conclusion: "failure" }));
    expect(calls).toEqual([]);
  });
});
